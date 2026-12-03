// kinematics and pose estimation engine powered by MediaPipe PoseLandmarker (33 landmarks).
// uses 3d metric world landmarks (origin at hip midpoint, metric units) for true 0° extension knee ROM,
// smoothed with 1-euro adaptive speed filtering to completely silence resting jitter.

import {
  PoseLandmarker,
  FilesetResolver,
  type NormalizedLandmark,
} from "@mediapipe/tasks-vision";
import { PoseLandmarkFilter, OneEuroFilter, type FilterableLandmark } from "./oneEuroFilter";

export { type NormalizedLandmark };

export const MEDIAPIPE_KEYPOINTS = {
  LEFT_SHOULDER: 11,
  RIGHT_SHOULDER: 12,
  LEFT_HIP: 23,
  RIGHT_HIP: 24,
  LEFT_KNEE: 25,
  RIGHT_KNEE: 26,
  LEFT_ANKLE: 27,
  RIGHT_ANKLE: 28,
  LEFT_HEEL: 29,
  RIGHT_HEEL: 30,
  LEFT_FOOT_INDEX: 31,
  RIGHT_FOOT_INDEX: 32,
} as const;

export interface PoseState {
  targetKneeAngle: number;
  leftKneeAngle: number;
  rightKneeAngle: number;
  // inference duration in milliseconds
  inferMs?: number;
  // side-on view alignment validation
  isSideAligned: boolean;
  sideAlignmentWarning: string | null;
  // estimated load bearing on injured leg (50 = symmetrical, <50 = offloaded to healthy, >50 = overloaded)
  weightDist: number;
  // trunk lean magnitude in degrees relative to vertical
  bodyLean: number;
  // direction of trunk lean relative to injury: "injured", "healthy", or "centered"
  leanDirection: "injured" | "healthy" | "centered";
  // leg physically closer to camera in side-on view ("left" | "right" | "unknown")
  nearSide: "left" | "right" | "unknown";
  // per-leg confidence — false when any key joint is occluded or below confidence threshold
  leftVisible: boolean;
  rightVisible: boolean;
  torsoVisible: boolean;
  trackingOk: boolean;
  // normalized landmarks formatted for skeleton drawing
  normalizedLandmarks: NormalizedLandmark[];
}

type Vec3 = [number, number, number];
type Vec2 = [number, number];

// 3d euclidean joint angle from metric world landmarks (0° = full extension, 180° = full flexion)
function getAngle3d(a: Vec3, b: Vec3, c: Vec3): number {
  const ba: Vec3 = [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const bc: Vec3 = [c[0] - b[0], c[1] - b[1], c[2] - b[2]];
  const dot = ba[0] * bc[0] + ba[1] * bc[1] + ba[2] * bc[2];
  const magBa = Math.sqrt(ba[0] ** 2 + ba[1] ** 2 + ba[2] ** 2);
  const magBc = Math.sqrt(bc[0] ** 2 + bc[1] ** 2 + bc[2] ** 2);
  const cosine = Math.max(-1, Math.min(1, dot / (magBa * magBc || 1e-6)));
  const internalAngle = (Math.acos(cosine) * 180) / Math.PI;
  return Math.max(0, Math.min(180, 180 - internalAngle));
}

// applies exponential moving average smoothing
function applyEma(curr: number, prev: number | null, alpha: number): number {
  if (prev === null || isNaN(prev)) return curr;
  return alpha * curr + (1 - alpha) * prev;
}

// torso visibility check: requires visible shoulder and hip and sufficient torso height
function isTorsoVisible(
  lSh?: NormalizedLandmark,
  rSh?: NormalizedLandmark,
  lHip?: NormalizedLandmark,
  rHip?: NormalizedLandmark
): boolean {
  if (!lSh || !rSh || !lHip || !rHip) return false;
  const visSh = Math.max(lSh.visibility ?? 0, rSh.visibility ?? 0);
  const visHip = Math.max(lHip.visibility ?? 0, rHip.visibility ?? 0);
  if (visSh < 0.6 || visHip < 0.6) return false;
  const torsoHeight = Math.hypot(
    (lSh.x + rSh.x) / 2 - (lHip.x + rHip.x) / 2,
    (lSh.y + rSh.y) / 2 - (lHip.y + rHip.y) / 2
  );
  return torsoHeight > 0.08;
}

// plausibility check for each leg. Knee ROM depends only on these three joints;
// torso landmarks must never gate this check.
// 1. knee and ankle have reasonable visibility; hip may be estimated near a cropped frame edge
// 2. knee and ankle are inside the frame; allow a small crop margin for the hip
// 3. 3D thigh and shank lengths are human-sized (0.20 to 0.75 m), thigh/shank ratio between 0.55 and 1.8
// 4. knee didn't jump wildly (> 0.28 of frame in a single frame)
function checkLegPlausibility(
  hip: NormalizedLandmark | undefined,
  knee: NormalizedLandmark | undefined,
  ankle: NormalizedLandmark | undefined,
  wHip: FilterableLandmark | undefined,
  wKnee: FilterableLandmark | undefined,
  wAnk: FilterableLandmark | undefined,
  prevKnee: Vec2 | null,
  heel: NormalizedLandmark | undefined,
  wHeel: FilterableLandmark | undefined
): boolean {
  if (!hip || !knee || !ankle || !wHip || !wKnee || !wAnk) return false;

  // The pelvis landmark can lose confidence when the camera crops at midriff
  // level. Keep it in the trust gate, but don't require torso-level confidence.
  if (
    (hip.visibility ?? 0) < 0.2 ||
    (knee.visibility ?? 0) < 0.45 ||
    (ankle.visibility ?? 0) < 0.60
  ) {
    return false;
  }

  // The knee and ankle must be on screen. The hip may sit just above the
  // image when framing starts around the waist, while its world position is
  // still usable for the hip-knee-ankle angle.
  if (
    knee.x < 0.01 || knee.x > 0.99 || knee.y < 0.01 || knee.y > 0.99 ||
    ankle.x < 0.01 || ankle.x > 0.99 || ankle.y < 0.01 || ankle.y > 0.99 ||
    hip.x < -0.10 || hip.x > 1.10 || hip.y < -0.25 || hip.y > 0.99
  ) {
    return false;
  }

  // 3. 3D thigh and shank lengths are human-sized (0.20 to 0.75 m), thigh/shank ratio between 0.55 and 1.8
  const thighLen = Math.hypot(
    wHip.x - wKnee.x,
    wHip.y - wKnee.y,
    (wHip.z ?? 0) - (wKnee.z ?? 0)
  );
  const shankLen = Math.hypot(
    wKnee.x - wAnk.x,
    wKnee.y - wAnk.y,
    (wKnee.z ?? 0) - (wAnk.z ?? 0)
  );

  if (thighLen < 0.20 || thighLen > 0.75) return false;
  if (shankLen < 0.20 || shankLen > 0.75) return false;

  // If the heel is confidently detected, verify the ankle sits close to the
  // foot rather than partway up the shin. This catches common ankle landmark
  // drift while leaving the ROM angle itself based only on hip, knee, ankle.
  if (heel && wHeel && (heel.visibility ?? 0) >= 0.35) {
    const heelToAnkle = Math.hypot(
      wAnk.x - wHeel.x,
      wAnk.y - wHeel.y,
      (wAnk.z ?? 0) - (wHeel.z ?? 0)
    );
    if (heelToAnkle > Math.min(0.24, shankLen * 0.48)) return false;
  }

  const ratio = thighLen / shankLen;
  if (ratio < 0.55 || ratio > 1.8) return false;

  // 4. reject a sudden knee landmark swap. Don't gate on hip motion: the
  // model's estimated pelvis point is less stable when the torso is cropped.
  if (prevKnee) {
    if (Math.hypot(knee.x - prevKnee[0], knee.y - prevKnee[1]) > 0.28) {
      return false;
    }
  }

  return true;
}

export class PoseEngine {
  injuredSide: "left" | "right" = "left";
  public alpha: number = 0.35;
  private landmarker: PoseLandmarker | null = null;
  private isInitializing = false;
  private initPromise: Promise<void> | null = null;
  private lastTimestampMs = -1;
  private lastPoseState: PoseState | null = null;
  private lastPoseStateTimestampMs = -Infinity;
  private readonly poseDropoutGraceMs = 250;

  // 1-euro filters tuned for rock-solid stability at rest and zero lag during motion
  private landmarkFilter = new PoseLandmarkFilter(33, 0.5, 0.02);
  private worldLandmarkFilter = new PoseLandmarkFilter(33, 0.5, 0.02);
  private angleFilterL = new OneEuroFilter(0.6, 0.02);
  private angleFilterR = new OneEuroFilter(0.6, 0.02);

  // temporal side-on alignment memory
  private prevShoulderRatio: number | null = null;
  private prevHipRatio: number | null = null;
  private prevW: number | null = null;
  private prevLean: number | null = null;

  // trust gate streak and temporal knee position
  private leftStreak = 0;
  private rightStreak = 0;
  private prevKneeL: Vec2 | null = null;
  private prevKneeR: Vec2 | null = null;
  private lastGoodAngleL: number | null = null;
  private lastGoodAngleR: number | null = null;
  private lastGoodTimeL: number | null = null;
  private lastGoodTimeR: number | null = null;
  private lastGoodTargetAngle: number | null = null;
  private lastGoodTargetTime: number | null = null;

  async init(): Promise<void> {
    if (this.landmarker) return Promise.resolve();
    if (this.isInitializing && this.initPromise) return this.initPromise;

    this.isInitializing = true;
    this.initPromise = (async () => {
      try {
        console.log("[PoseEngine] Initializing MediaPipe FilesetResolver...");
        const vision = await FilesetResolver.forVisionTasks(
          "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.0.1/wasm"
        );
        console.log("[PoseEngine] FilesetResolver ready. Creating PoseLandmarker...");

        const modelUrl =
          "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/latest/pose_landmarker_full.task";

        try {
          this.landmarker = await PoseLandmarker.createFromOptions(vision, {
            baseOptions: {
              modelAssetPath: modelUrl,
              delegate: "GPU",
            },
            runningMode: "VIDEO",
            numPoses: 1,
            minPoseDetectionConfidence: 0.4,
            minPosePresenceConfidence: 0.4,
            minTrackingConfidence: 0.4,
          });
          console.log("[PoseEngine] PoseLandmarker initialized with GPU delegate.");
        } catch (gpuErr) {
          console.warn("[PoseEngine] GPU delegate failed, falling back to CPU:", gpuErr);
          this.landmarker = await PoseLandmarker.createFromOptions(vision, {
            baseOptions: {
              modelAssetPath: modelUrl,
              delegate: "CPU",
            },
            runningMode: "VIDEO",
            numPoses: 1,
            minPoseDetectionConfidence: 0.4,
            minPosePresenceConfidence: 0.4,
            minTrackingConfidence: 0.4,
          });
          console.log("[PoseEngine] PoseLandmarker initialized with CPU delegate.");
        }
      } catch (err) {
        console.error("[PoseEngine] Failed to initialize PoseLandmarker:", err);
        throw err;
      } finally {
        this.isInitializing = false;
      }
    })();

    return this.initPromise;
  }

  // resets temporal EMA filters when switching exercises or sides
  resetFilters(): void {
    this.landmarkFilter.reset();
    this.worldLandmarkFilter.reset();
    this.angleFilterL.reset();
    this.angleFilterR.reset();
    this.prevW = null;
    this.prevLean = null;
    this.prevShoulderRatio = null;
    this.prevHipRatio = null;
    this.lastPoseState = null;
    this.lastPoseStateTimestampMs = -Infinity;
    this.leftStreak = 0;
    this.rightStreak = 0;
    this.prevKneeL = null;
    this.prevKneeR = null;
    this.lastGoodAngleL = null;
    this.lastGoodAngleR = null;
    this.lastGoodTimeL = null;
    this.lastGoodTimeR = null;
    this.lastGoodTargetAngle = null;
    this.lastGoodTargetTime = null;
  }

  // processes video frame directly via MediaPipe PoseLandmarker
  processFrame(
    video: HTMLVideoElement,
    timestampMs: number,
    _isFrontal?: boolean
  ): PoseState | null {
    if (!this.landmarker || !video || video.readyState < 2) {
      return null;
    }

    let validTimestamp = timestampMs;
    if (validTimestamp <= this.lastTimestampMs) {
      validTimestamp = this.lastTimestampMs + 1;
    }
    this.lastTimestampMs = validTimestamp;

    let result;
    const t0 = performance.now();
    try {
      result = this.landmarker.detectForVideo(video, validTimestamp);
    } catch (err) {
      console.warn("[PoseEngine] detectForVideo error:", err);
      return this.getRecentPose(validTimestamp);
    }
    const inferMs = Math.round((performance.now() - t0) * 10) / 10;

    if (
      !result ||
      !result.landmarks ||
      result.landmarks.length === 0 ||
      !result.landmarks[0] ||
      !result.worldLandmarks ||
      !result.worldLandmarks[0] ||
      result.worldLandmarks[0].length === 0
    ) {
      return this.getRecentPose(validTimestamp);
    }

    const rawNorm = result.landmarks[0];
    const rawWorld = result.worldLandmarks[0];

    // apply 1-euro adaptive speed filtering: heavy noise smoothing at rest, zero lag when moving
    const normalizedLandmarks: NormalizedLandmark[] = this.landmarkFilter.filter(rawNorm, validTimestamp);
    const worldLandmarks = this.worldLandmarkFilter.filter(rawWorld, validTimestamp);

    // key landmark references
    const lSh = normalizedLandmarks[MEDIAPIPE_KEYPOINTS.LEFT_SHOULDER];
    const rSh = normalizedLandmarks[MEDIAPIPE_KEYPOINTS.RIGHT_SHOULDER];
    const lHip = normalizedLandmarks[MEDIAPIPE_KEYPOINTS.LEFT_HIP];
    const rHip = normalizedLandmarks[MEDIAPIPE_KEYPOINTS.RIGHT_HIP];
    const lKnee = normalizedLandmarks[MEDIAPIPE_KEYPOINTS.LEFT_KNEE];
    const rKnee = normalizedLandmarks[MEDIAPIPE_KEYPOINTS.RIGHT_KNEE];
    const lAnkle = normalizedLandmarks[MEDIAPIPE_KEYPOINTS.LEFT_ANKLE];
    const rAnkle = normalizedLandmarks[MEDIAPIPE_KEYPOINTS.RIGHT_ANKLE];

    // world landmarks for 3d metric angle (bone rotation centers reach true 0° extension)
    const wLHip = worldLandmarks[MEDIAPIPE_KEYPOINTS.LEFT_HIP];
    const wRHip = worldLandmarks[MEDIAPIPE_KEYPOINTS.RIGHT_HIP];
    const wLKnee = worldLandmarks[MEDIAPIPE_KEYPOINTS.LEFT_KNEE];
    const wRKnee = worldLandmarks[MEDIAPIPE_KEYPOINTS.RIGHT_KNEE];
    const wLAnk = worldLandmarks[MEDIAPIPE_KEYPOINTS.LEFT_ANKLE];
    const wRAnk = worldLandmarks[MEDIAPIPE_KEYPOINTS.RIGHT_ANKLE];
    const wLHeel = worldLandmarks[MEDIAPIPE_KEYPOINTS.LEFT_HEEL];
    const wRHeel = worldLandmarks[MEDIAPIPE_KEYPOINTS.RIGHT_HEEL];
    const lHeel = normalizedLandmarks[MEDIAPIPE_KEYPOINTS.LEFT_HEEL];
    const rHeel = normalizedLandmarks[MEDIAPIPE_KEYPOINTS.RIGHT_HEEL];

    // plausibility checks for each leg (hysteresis streak prevents frame-to-frame dropouts)
    const isLeftGood = checkLegPlausibility(
      lHip, lKnee, lAnkle, wLHip, wLKnee, wLAnk, this.prevKneeL, lHeel, wLHeel
    );
    if (isLeftGood) {
      this.leftStreak = Math.min(10, this.leftStreak + 1);
      this.prevKneeL = [lKnee.x, lKnee.y];
    } else {
      // Keep visibility through brief confidence dips instead of flashing lost.
      this.leftStreak = Math.max(0, this.leftStreak - 1);
    }

    const isRightGood = checkLegPlausibility(
      rHip, rKnee, rAnkle, wRHip, wRKnee, wRAnk, this.prevKneeR, rHeel, wRHeel
    );
    if (isRightGood) {
      this.rightStreak = Math.min(10, this.rightStreak + 1);
      this.prevKneeR = [rKnee.x, rKnee.y];
    } else {
      this.rightStreak = Math.max(0, this.rightStreak - 1);
    }

    const leftVisible = this.leftStreak >= 3;
    const rightVisible = this.rightStreak >= 3;
    const trackingOk = this.injuredSide === "left" ? leftVisible : rightVisible;

    // determine near side from depth
    let nearSide: "left" | "right" | "unknown" = "unknown";
    if (lKnee && rKnee) {
      if (lKnee.z !== undefined && rKnee.z !== undefined) {
        nearSide = lKnee.z < rKnee.z - 0.05 ? "left" : rKnee.z < lKnee.z - 0.05 ? "right" : "unknown";
      }
    }

    // compute 3D metric knee angles directly from filtered world landmarks
    const rawAngleL = getAngle3d(
      [wLHip.x, wLHip.y, wLHip.z ?? 0],
      [wLKnee.x, wLKnee.y, wLKnee.z ?? 0],
      [wLAnk.x, wLAnk.y, wLAnk.z ?? 0]
    );
    const rawAngleR = getAngle3d(
      [wRHip.x, wRHip.y, wRHip.z ?? 0],
      [wRKnee.x, wRKnee.y, wRKnee.z ?? 0],
      [wRAnk.x, wRAnk.y, wRAnk.z ?? 0]
    );

    // 1-euro angle filter completely silences resting jitter while following fast movements with zero lag
    let angleL: number;
    if (leftVisible && !isNaN(rawAngleL)) {
      angleL = this.angleFilterL.filter(rawAngleL, validTimestamp);
      this.lastGoodAngleL = angleL;
      this.lastGoodTimeL = validTimestamp;
    } else if (this.lastGoodAngleL !== null && this.lastGoodTimeL !== null && validTimestamp - this.lastGoodTimeL <= 300) {
      angleL = this.lastGoodAngleL;
    } else {
      angleL = isNaN(rawAngleL) ? 0 : rawAngleL;
    }

    let angleR: number;
    if (rightVisible && !isNaN(rawAngleR)) {
      angleR = this.angleFilterR.filter(rawAngleR, validTimestamp);
      this.lastGoodAngleR = angleR;
      this.lastGoodTimeR = validTimestamp;
    } else if (this.lastGoodAngleR !== null && this.lastGoodTimeR !== null && validTimestamp - this.lastGoodTimeR <= 300) {
      angleR = this.lastGoodAngleR;
    } else {
      angleR = isNaN(rawAngleR) ? 0 : rawAngleR;
    }

    let targetAngle = this.injuredSide === "left" ? angleL : angleR;

    if (trackingOk) {
      this.lastGoodTargetAngle = targetAngle;
      this.lastGoodTargetTime = validTimestamp;
    } else {
      if (this.lastGoodTargetAngle !== null && this.lastGoodTargetTime !== null && validTimestamp - this.lastGoodTargetTime <= 300) {
        targetAngle = this.lastGoodTargetAngle;
      } else if (this.lastGoodTargetTime !== null && validTimestamp - this.lastGoodTargetTime > 1500) {
        this.resetFilters();
      }
    }

    // torso visibility check: prevents fake load and lean numbers when torso is out of frame
    const torsoVisible = isTorsoVisible(lSh, rSh, lHip, rHip);

    // side-on view alignment check
    let isSideAligned = true;
    let sideAlignmentWarning: string | null = null;
    let leanDirection: "injured" | "healthy" | "centered" = "centered";

    if (torsoVisible) {
      const shoulderSpan = Math.abs(lSh.x - rSh.x);
      const hipSpan = Math.abs(lHip.x - rHip.x);
      const torsoHeight = Math.hypot(
        (lSh.x + rSh.x) / 2 - (lHip.x + rHip.x) / 2,
        (lSh.y + rSh.y) / 2 - (lHip.y + rHip.y) / 2
      );

      if (torsoHeight > 0.08) {
        const rawShoulderRatio = shoulderSpan / torsoHeight;
        const rawHipRatio = hipSpan / torsoHeight;
        this.prevShoulderRatio = applyEma(rawShoulderRatio, this.prevShoulderRatio, 0.25);
        this.prevHipRatio = applyEma(rawHipRatio, this.prevHipRatio, 0.25);

        const smoothShoulder = this.prevShoulderRatio ?? rawShoulderRatio;
        const smoothHip = this.prevHipRatio ?? rawHipRatio;

        if (smoothShoulder > 0.46 || smoothHip > 0.40) {
          isSideAligned = false;
          sideAlignmentWarning = "Turn 90° sideways to the camera";
        }
      }

      // frontal plane metrics:
      // 1. weight distribution across feet
      const comX = (lSh.x + rSh.x) / 2;
      const bosWidth = Math.abs(rAnkle.x - lAnkle.x);
      const healthyAnkleX = this.injuredSide === "left" ? rAnkle.x : lAnkle.x;

      let rawW = 50;
      if (bosWidth > 0.05) {
        const distFromHealthy = Math.abs(comX - healthyAnkleX);
        rawW = Math.max(0, Math.min(100, (distFromHealthy / bosWidth) * 100));
      }
      this.prevW = applyEma(rawW, this.prevW, 0.35);

      // 2. trunk lean relative to true vertical
      const midSh: Vec2 = [(lSh.x + rSh.x) / 2, (lSh.y + rSh.y) / 2];
      const midHip: Vec2 = [(lHip.x + rHip.x) / 2, (lHip.y + rHip.y) / 2];
      const trunkVec: Vec2 = [midSh[0] - midHip[0], midSh[1] - midHip[1]];
      const vertical: Vec2 = [0, -1];
      const trunkNorm = Math.sqrt(trunkVec[0] ** 2 + trunkVec[1] ** 2);

      let rawBodyLean = 0;
      if (trunkNorm > 0) {
        const dot = trunkVec[0] * vertical[0] + trunkVec[1] * vertical[1];
        const cosine = Math.max(-1, Math.min(1, dot / trunkNorm));
        rawBodyLean = (Math.acos(cosine) * 180) / Math.PI;
      }

      const lateralShift = trunkVec[0];
      if (Math.abs(lateralShift) < 0.015 || rawBodyLean < 2) {
        leanDirection = "centered";
      } else {
        const leaningSide = lateralShift > 0 ? "left" : "right";
        leanDirection = leaningSide === this.injuredSide ? "injured" : "healthy";
      }
      this.prevLean = applyEma(rawBodyLean, this.prevLean, 0.35);
    }

    const poseState: PoseState = {
      targetKneeAngle: targetAngle,
      leftKneeAngle: angleL,
      rightKneeAngle: angleR,
      inferMs,
      isSideAligned,
      sideAlignmentWarning,
      weightDist: torsoVisible ? (this.prevW ?? 50) : 50,
      bodyLean: torsoVisible ? (this.prevLean ?? 0) : 0,
      leanDirection: torsoVisible ? leanDirection : "centered",
      nearSide,
      leftVisible,
      rightVisible,
      torsoVisible,
      trackingOk,
      normalizedLandmarks,
    };
    this.lastPoseState = poseState;
    this.lastPoseStateTimestampMs = validTimestamp;
    return poseState;
  }

  private getRecentPose(timestampMs: number): PoseState | null {
    return timestampMs - this.lastPoseStateTimestampMs <= this.poseDropoutGraceMs
      ? this.lastPoseState
      : null;
  }
}
