// core component: acquires webcam, runs MediaPipe PoseLandmarker continuously on GPU,
// and renders the smoothed skeleton overlay + hud on canvas stacked on top of video.

import { useEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import type { PoseEngine, PoseState } from "../engine/poseEngine";
import { drawSkeleton, drawFrontalDiagnostics } from "../engine/drawUtils";

interface CameraViewProps {
  engineRef: RefObject<PoseEngine>;
  isFrontal?: boolean;
  filterSide?: "left" | "right" | "all";
  isActive?: boolean;
  canClick?: boolean;
  onFrame?: (state: PoseState | null) => void;
  renderHud?: (
    ctx: CanvasRenderingContext2D,
    state: PoseState | null,
    width: number,
    height: number
  ) => void;
  onCanvasClick?: () => void;
  children?: React.ReactNode;
}

export default function CameraView({
  engineRef,
  isFrontal,
  filterSide,
  isActive,
  canClick,
  onFrame,
  renderHud,
  onCanvasClick,
  children,
}: CameraViewProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [modelReady, setModelReady] = useState(false);
  const [metrics, setMetrics] = useState({ inferMs: 0, fps: 0 });
  const [camAspect, setCamAspect] = useState<number>(16 / 9);

  const latestPoseStateRef = useRef<PoseState | null>(null);
  const fpsCountRef = useRef(0);
  const fpsLastSampleRef = useRef(0);

  // keep callback refs fresh so the continuous RAF loop never drops frames
  const onFrameRef = useRef(onFrame);
  const renderHudRef = useRef(renderHud);
  const isFrontalRef = useRef(isFrontal);
  const filterSideRef = useRef(filterSide);

  useEffect(() => {
    onFrameRef.current = onFrame;
    renderHudRef.current = renderHud;
    isFrontalRef.current = isFrontal;
    filterSideRef.current = filterSide;
  });

  // initialize MediaPipe PoseLandmarker model
  useEffect(() => {
    let isCancelled = false;

    async function loadPoseModel() {
      try {
        await engineRef.current.init();
        if (!isCancelled) {
          setModelReady(true);
        }
      } catch (err: any) {
        console.error("[CameraView] Failed to initialize MediaPipe PoseLandmarker:", err);
      }
    }

    loadPoseModel();

    return () => {
      isCancelled = true;
    };
  }, [engineRef]);

  // start webcam stream
  useEffect(() => {
    let stream: MediaStream | null = null;

    async function startCamera() {
      try {
        // request 16:9 720p resolution matching the UI aspect ratio and HUD canvas scaling
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            width: { ideal: 1280 },
            height: { ideal: 720 },
            facingMode: "user",
          },
          audio: false,
        });

        if (videoRef.current) {
          videoRef.current.srcObject = stream;
        }
      } catch (err: any) {
        setCameraError(
          err.name === "NotAllowedError"
            ? "Camera permission denied. Please allow camera access in your browser."
            : `Unable to access camera: ${err.message}`
        );
      }
    }

    startCamera();

    return () => {
      if (stream) {
        stream.getTracks().forEach((track) => track.stop());
      }
    };
  }, []);

  // continuous synchronous MediaPipe pose estimation & render loop
  useEffect(() => {
    let isRunning = true;
    let animId = 0;
    let lastTime = -1;
    fpsLastSampleRef.current = performance.now();
    fpsCountRef.current = 0;

    function renderLoop() {
      if (!isRunning) return;

      const video = videoRef.current;
      const canvas = canvasRef.current;

      if (
        video &&
        canvas &&
        video.readyState >= 2 &&
        video.videoWidth > 0 &&
        video.videoHeight > 0
      ) {
        // sync canvas internal buffer dimensions and container aspect ratio to webcam stream
        if (
          canvas.width !== video.videoWidth ||
          canvas.height !== video.videoHeight
        ) {
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
          setCamAspect(video.videoWidth / video.videoHeight);
        }

        const ctx = canvas.getContext("2d");
        if (ctx) {
          const now = performance.now();
          const timestamp = now > lastTime ? now : lastTime + 1;
          lastTime = timestamp;

          let state: PoseState | null = null;
          if (modelReady) {
            try {
              state = engineRef.current.processFrame(video, timestamp, isFrontalRef.current);
            } catch (err) {
              console.warn("[CameraView] processFrame error:", err);
            }
          }

          if (state) {
            latestPoseStateRef.current = state;
            onFrameRef.current?.(state);

            // update FPS & inferMs metrics once every second
            fpsCountRef.current++;
            const elapsed = now - fpsLastSampleRef.current;
            if (elapsed >= 1000) {
              setMetrics({
                inferMs: state.inferMs ?? 0,
                fps: Math.round((fpsCountRef.current * 1000) / elapsed),
              });
              fpsCountRef.current = 0;
              fpsLastSampleRef.current = now;
            }
          } else {
            latestPoseStateRef.current = null;
            onFrameRef.current?.(null);
          }

          const currentPose = state ?? latestPoseStateRef.current;

          // clear canvas frame
          ctx.clearRect(0, 0, canvas.width, canvas.height);

          // draw skeleton in mirrored selfie coordinates
          ctx.save();
          ctx.translate(canvas.width, 0);
          ctx.scale(-1, 1);
          if (
            currentPose &&
            (currentPose.leftVisible || currentPose.rightVisible) &&
            currentPose.normalizedLandmarks
          ) {
            drawSkeleton(
              ctx,
              currentPose.normalizedLandmarks,
              canvas.width,
              canvas.height,
              filterSideRef.current,
              { left: currentPose.leftVisible, right: currentPose.rightVisible }
            );

            // draw frontal diagnostic overlays (plumb line, knee valgus, pelvic tilt)
            if (isFrontalRef.current) {
              drawFrontalDiagnostics(
                ctx,
                currentPose.normalizedLandmarks,
                canvas.width,
                canvas.height,
                filterSideRef.current
              );
            }
          }
          ctx.restore();

          // draw HUD text un-mirrored so it reads left-to-right
          if (renderHudRef.current) {
            renderHudRef.current(ctx, currentPose, canvas.width, canvas.height);
          }
        }
      }

      animId = requestAnimationFrame(renderLoop);
    }

    animId = requestAnimationFrame(renderLoop);

    return () => {
      isRunning = false;
      cancelAnimationFrame(animId);
    };
  }, [modelReady, engineRef]);

  if (cameraError) {
    return (
      <div className="camera-error glass-card">
        <h3>Camera Error</h3>
        <p>{cameraError}</p>
        <button
          className="btn btn-primary"
          style={{ marginTop: "1rem" }}
          onClick={() => window.location.reload()}
        >
          Retry
        </button>
      </div>
    );
  }

  const containerStyle = {
    "--cam-aspect": String(camAspect),
  } as CSSProperties;

  return (
    <div
      className={`camera-container ${isActive ? "active-session" : ""} ${canClick ? "can-click" : ""}`}
      onClick={canClick ? onCanvasClick : undefined}
      role={canClick ? "button" : undefined}
      tabIndex={canClick ? 0 : -1}
      title={canClick ? "Click to lock calibration or advance" : "Pocket Physio Camera"}
      style={containerStyle}
    >
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
      />
      <canvas
        ref={canvasRef}
      />

      {/* Model status badge */}
      <div className="fallback-hud-badge">
        <span
          className={`status-dot ${modelReady ? "ready" : "loading"}`}
        />
        {modelReady
          ? metrics.fps > 0
            ? `MediaPipe 3D GPU (${Math.round(metrics.inferMs)}ms · ${metrics.fps} FPS)`
            : "MediaPipe 3D GPU"
          : "Loading Model..."}
      </div>

      {/* Foreground overlays such as HUD text on the left */}
      {children}
    </div>
  );
}
