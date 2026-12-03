// state machine that mirrors the calibration and tracking flow from main.py.
// manages mode selection, auto/manual calibration, and live tracking.
// supports keyboard shortcuts ('a', 'm', 'q', Space, Enter), canvas clicks, and on-screen controls.

import { useState, useRef, useCallback, useEffect } from "react";
import { PoseEngine, type PoseState } from "../engine/poseEngine";
import { KinematicsTracker, type TrackingFeedback } from "../engine/kinematicsTracker";
import CameraView from "./CameraView";
import SessionSummary from "./SessionSummary";
import ShortcutsModal from "./ShortcutsModal";
import ModeSelectModal from "./ModeSelectModal";
import SideSelectModal from "./SideSelectModal";
import { drawHudText, drawTargetArcGauge } from "../engine/drawUtils";

type TrackingMode = "watcher" | "trainer";
type TrainerSubMode = "freestyle" | "planned";

type CalibState =
  | "loading"
  | "mode_select"
  | "side_select"
  | "auto_calibrate_countdown"
  | "auto_calibrate"
  | "manual_min_l"
  | "manual_max_l"
  | "manual_min_r"
  | "manual_max_r"
  | "tracking_mode_select"
  | "tracking"
  | "session_end";

function getPercentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = (p / 100) * (sorted.length - 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  const weight = index - lower;
  return sorted[lower] * (1 - weight) + sorted[upper] * weight;
}

function getMedian(arr: number[]): number {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

const CALIB_DELAY = 5; // seconds

type PlannedPattern = "sequential" | "alternating";

interface CalibrationFlowProps {
  isShortcutsOpen?: boolean;
  onOpenShortcuts?: () => void;
  onCloseShortcuts?: () => void;
}

export default function CalibrationFlow({
  isShortcutsOpen: externalShortcutsOpen,
  onOpenShortcuts: externalOpenShortcuts,
  onCloseShortcuts: externalCloseShortcuts,
}: CalibrationFlowProps = {}) {
  const [internalShortcutsOpen, setInternalShortcutsOpen] = useState<boolean>(false);

  const isShortcutsOpen =
    externalShortcutsOpen !== undefined
      ? externalShortcutsOpen
      : internalShortcutsOpen;

  const handleOpenShortcuts = useCallback(() => {
    if (externalOpenShortcuts) {
      externalOpenShortcuts();
    } else {
      setInternalShortcutsOpen(true);
    }
  }, [externalOpenShortcuts]);

  const handleCloseShortcuts = useCallback(() => {
    if (externalCloseShortcuts) {
      externalCloseShortcuts();
    } else {
      setInternalShortcutsOpen(false);
    }
  }, [externalCloseShortcuts]);

  const [state, setState] = useState<CalibState>("loading");
  const [trackingMode, setTrackingMode] = useState<TrackingMode>("watcher");
  const [trainerSubMode, setTrainerSubMode] = useState<TrainerSubMode>("freestyle");
  const [plannedTargetReps, setPlannedTargetReps] = useState<number>(5);
  const [plannedPattern, setPlannedPattern] = useState<PlannedPattern>("sequential");

  // planned routine modal pop-up state
  const [showPlannedModal, setShowPlannedModal] = useState<boolean>(false);
  const [showRecalibrateModal, setShowRecalibrateModal] = useState<boolean>(false);
  const [recalibrateCountdown, setRecalibrateCountdown] = useState<number>(5);
  const [isTrainingCompleteModal, setIsTrainingCompleteModal] = useState<boolean>(false);
  const [plannedRepInput, setPlannedRepInput] = useState<string>("5");
  const [plannedDurationInput, setPlannedDurationInput] = useState<string>("1.0");
  const [plannedInputError, setPlannedInputError] = useState<string | null>(null);

  const [showInfoPopup, setShowInfoPopup] = useState<boolean>(false);

  const [engineReady, setEngineReady] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const engineRef = useRef(new PoseEngine());
  const trackerRef = useRef(new KinematicsTracker("left"));
  const latestPoseRef = useRef<PoseState | null>(null);
  const completionTriggeredRef = useRef<boolean>(false);

  // 5-second auto-dismiss for tracking info popup modal
  useEffect(() => {
    if (!showInfoPopup) return;
    const timer = setTimeout(() => {
      setShowInfoPopup(false);
    }, 5000);
    return () => clearTimeout(timer);
  }, [showInfoPopup]);

  // Open info popup whenever training mode is entered
  useEffect(() => {
    if (state === "tracking" && trackingMode === "trainer") {
      setShowInfoPopup(true);
    }
  }, [state, trackingMode]);

  // 5-second auto-closing countdown for recalibration confirmation modal
  useEffect(() => {
    if (!showRecalibrateModal) return;

    setRecalibrateCountdown(5);
    const interval = setInterval(() => {
      setRecalibrateCountdown((prev) => {
        if (prev <= 1) {
          clearInterval(interval);
          setShowRecalibrateModal(false);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(interval);
  }, [showRecalibrateModal]);

  const handleSavePlannedConfig = useCallback(() => {
    const parsedReps = parseInt(plannedRepInput.trim(), 10);
    const parsedDuration = parseFloat(plannedDurationInput.trim());

    if (isNaN(parsedReps) || !Number.isInteger(parsedReps) || parsedReps < 1 || parsedReps > 99) {
      setPlannedInputError("Target reps must be a whole number between 1 and 99.");
      return;
    }

    if (isNaN(parsedDuration) || parsedDuration < 0.1 || parsedDuration > 30.0) {
      setPlannedInputError("Hold duration must be a number between 0.1 and 30 seconds.");
      return;
    }

    const roundedDuration = Math.round(parsedDuration * 10) / 10;
    setPlannedTargetReps(parsedReps);
    trackerRef.current.setTargetHoldDuration(roundedDuration);
    trackerRef.current.resetPlannedStats();
    completionTriggeredRef.current = false;
    setPlannedInputError(null);
    setShowPlannedModal(false);
    setIsTrainingCompleteModal(false);
    setTrainerSubMode("planned");
  }, [plannedRepInput, plannedDurationInput]);

  // calibration accumulators
  const minL = useRef<number | null>(null);
  const maxL = useRef<number | null>(null);
  const minR = useRef<number | null>(null);
  const maxR = useRef<number | null>(null);
  const autoAnglesL = useRef<number[]>([]);
  const autoAnglesR = useRef<number[]>([]);
  const manualAnglesL = useRef<number[]>([]);
  const manualAnglesR = useRef<number[]>([]);
  const lastConfidentManualL = useRef<number | null>(null);
  const lastConfidentManualR = useRef<number | null>(null);
  const feedbackRef = useRef<TrackingFeedback | null>(null);
  const countdownStart = useRef<number>(0);
  const selectedCalibSide = useRef<"left" | "right" | "both">("both");

  // session tracking for summary
  const sessionMaxLean = useRef(0);
  const sessionMaxLoad = useRef(0);
  const hasWatchingDataRef = useRef(false);
  const hasTrainingDataRef = useRef(false);
  const previousStateRef = useRef<CalibState>("tracking");

  // reset all session and calibration state back to mode selection screen
  const resetSession = useCallback(() => {
    handleCloseShortcuts();
    setShowRecalibrateModal(false);
    minL.current = maxL.current = minR.current = maxR.current = null;
    autoAnglesL.current = [];
    autoAnglesR.current = [];
    manualAnglesL.current = [];
    manualAnglesR.current = [];
    lastConfidentManualL.current = null;
    lastConfidentManualR.current = null;
    feedbackRef.current = null;
    engineRef.current.resetFilters();
    sessionMaxLean.current = 0;
    sessionMaxLoad.current = 0;
    hasWatchingDataRef.current = false;
    hasTrainingDataRef.current = false;
    setShowPlannedModal(false);
    setPlannedInputError(null);
    trackerRef.current.updateLimits(null, null);
    trackerRef.current.resetRepStats();
    setState("mode_select");
  }, [handleCloseShortcuts]);

  // start auto calibration flow — automatically measures both legs
  const startAutoCalib = useCallback(() => {
    handleCloseShortcuts();
    countdownStart.current = performance.now();
    minL.current = maxL.current = minR.current = maxR.current = null;
    autoAnglesL.current = [];
    autoAnglesR.current = [];
    manualAnglesL.current = [];
    manualAnglesR.current = [];
    lastConfidentManualL.current = null;
    lastConfidentManualR.current = null;
    feedbackRef.current = null;
    engineRef.current.resetFilters();
    engineRef.current.alpha = 0.6; // faster response during calibration
    setState("auto_calibrate_countdown");
  }, [handleCloseShortcuts]);

  // start manual calibration flow - prompts side selection modal
  const startManualCalib = useCallback(() => {
    handleCloseShortcuts();
    minL.current = maxL.current = minR.current = maxR.current = null;
    autoAnglesL.current = [];
    autoAnglesR.current = [];
    manualAnglesL.current = [];
    manualAnglesR.current = [];
    lastConfidentManualL.current = null;
    lastConfidentManualR.current = null;
    feedbackRef.current = null;
    engineRef.current.resetFilters();
    setState("side_select");
  }, [handleCloseShortcuts]);

  // handle side chosen for manual calibration
  const handleSideChosen = useCallback((side: "left" | "right" | "both") => {
    selectedCalibSide.current = side;
    minL.current = maxL.current = minR.current = maxR.current = null;
    autoAnglesL.current = [];
    autoAnglesR.current = [];
    manualAnglesL.current = [];
    manualAnglesR.current = [];
    lastConfidentManualL.current = null;
    lastConfidentManualR.current = null;
    feedbackRef.current = null;
    engineRef.current.resetFilters();

    if (side === "left") {
      engineRef.current.injuredSide = "left";
      trackerRef.current.injuredSide = "left";
      setState("manual_min_l");
    } else if (side === "right") {
      engineRef.current.injuredSide = "right";
      trackerRef.current.injuredSide = "right";
      setState("manual_min_r");
    } else {
      setState("manual_min_l");
    }
  }, []);

  // reliable countdown timer effect
  useEffect(() => {
    if (state !== "auto_calibrate_countdown") return;

    const interval = setInterval(() => {
      const elapsed = (performance.now() - countdownStart.current) / 1000;
      if (elapsed >= CALIB_DELAY) {
        setState("auto_calibrate");
      }
    }, 100);

    return () => clearInterval(interval);
  }, [state]);

  // initialize the mediapipe engine on mount
  useEffect(() => {
    let mounted = true;
    engineRef.current
      .init()
      .then(() => {
        if (mounted) {
          setEngineReady(true);
          setState("mode_select");
        }
      })
      .catch((err) => {
        if (mounted) {
          setErrorMessage(
            err instanceof Error
              ? err.message
              : "Failed to initialize MediaPipe pose tracker"
          );
        }
      });

    return () => {
      mounted = false;
    };
  }, []);

  // advance / lock step handler (shared by click, on-screen button, and keyboard)
  const handleLockOrAdvance = useCallback(() => {
    const engine = engineRef.current;
    const tracker = trackerRef.current;

    if (state === "mode_select") {
      startAutoCalib();
    } else if (state === "auto_calibrate") {
      if (
        minL.current === null ||
        maxL.current === null ||
        minR.current === null ||
        maxR.current === null
      ) {
        return;
      }

      const romL = maxL.current - minL.current;
      const romR = maxR.current - minR.current;
      engine.injuredSide = romL < romR ? "left" : "right";
      engine.alpha = 0.25;
      engine.resetFilters();

      const injMin = engine.injuredSide === "left" ? minL.current : minR.current;
      const injMax = engine.injuredSide === "left" ? maxL.current : maxR.current;

      tracker.injuredSide = engine.injuredSide;
      tracker.updateLimits(injMin, injMax);
      sessionMaxLean.current = 0;
      sessionMaxLoad.current = 0;
      setState("tracking_mode_select");
    } else if (state === "manual_min_l") {
      const angle =
        manualAnglesL.current.length >= 8
          ? getMedian(manualAnglesL.current)
          : lastConfidentManualL.current;
      if (angle === null) return;
      minL.current = angle;
      manualAnglesL.current = [];
      lastConfidentManualL.current = null;
      setState("manual_max_l");
    } else if (state === "manual_max_l") {
      const angle =
        manualAnglesL.current.length >= 8
          ? getMedian(manualAnglesL.current)
          : lastConfidentManualL.current;
      if (angle === null) return;
      maxL.current = angle;
      manualAnglesL.current = [];
      lastConfidentManualL.current = null;

      if (selectedCalibSide.current === "left") {
        if (minL.current === null || maxL.current === null) return;
        engine.injuredSide = "left";
        engine.alpha = 0.25;
        engine.resetFilters();
        tracker.injuredSide = "left";
        tracker.updateLimits(minL.current, maxL.current);
        sessionMaxLean.current = 0;
        sessionMaxLoad.current = 0;
        setState("tracking_mode_select");
      } else {
        setState("manual_min_r");
      }
    } else if (state === "manual_min_r") {
      const angle =
        manualAnglesR.current.length >= 8
          ? getMedian(manualAnglesR.current)
          : lastConfidentManualR.current;
      if (angle === null) return;
      minR.current = angle;
      manualAnglesR.current = [];
      lastConfidentManualR.current = null;
      setState("manual_max_r");
    } else if (state === "manual_max_r") {
      const angle =
        manualAnglesR.current.length >= 8
          ? getMedian(manualAnglesR.current)
          : lastConfidentManualR.current;
      if (angle === null) return;
      maxR.current = angle;
      manualAnglesR.current = [];
      lastConfidentManualR.current = null;

      if (selectedCalibSide.current === "right") {
        if (minR.current === null || maxR.current === null) return;
        engine.injuredSide = "right";
        engine.alpha = 0.25;
        engine.resetFilters();
        tracker.injuredSide = "right";
        tracker.updateLimits(minR.current, maxR.current);
        sessionMaxLean.current = 0;
        sessionMaxLoad.current = 0;
        setState("tracking_mode_select");
      } else {
        if (
          minL.current === null ||
          maxL.current === null ||
          minR.current === null ||
          maxR.current === null
        ) {
          return;
        }

        const romL = maxL.current - minL.current;
        const romR = maxR.current - minR.current;
        engine.injuredSide = romL < romR ? "left" : "right";
        engine.alpha = 0.25;
        engine.resetFilters();

        const injMin = engine.injuredSide === "left" ? minL.current : minR.current;
        const injMax = engine.injuredSide === "left" ? maxL.current : maxR.current;
        tracker.injuredSide = engine.injuredSide;
        tracker.updateLimits(injMin, injMax);
        sessionMaxLean.current = 0;
        sessionMaxLoad.current = 0;
        setState("tracking_mode_select");
      }
    } else if (state === "tracking_mode_select") {
      setState("tracking");
      setShowInfoPopup(true);
    } else if (state === "tracking") {
      return;
    }
  }, [state, startAutoCalib]);

  // keyboard handler for mode selection & step locking
  useEffect(() => {
    function handleKey(e: KeyboardEvent) {
      if (showPlannedModal) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      // handle shortcuts inside recalibration confirmation modal
      if (showRecalibrateModal) {
        if (e.key === "q" || e.key === "Q" || e.key === "y" || e.key === "Y" || e.key === "Enter") {
          e.preventDefault();
          setShowRecalibrateModal(false);
          resetSession();
        } else if (e.key === "Escape" || e.key === "n" || e.key === "N") {
          e.preventDefault();
          setShowRecalibrateModal(false);
        }
        return;
      }

      // ignore typing in form inputs
      if (
        document.activeElement?.tagName === "INPUT" ||
        document.activeElement?.tagName === "TEXTAREA"
      ) {
        return;
      }

      if (state === "mode_select") {
        if (e.key === "q" || e.key === "Q") {
          resetSession();
          return;
        }
        if (e.key === "a" || e.key === "A") {
          startAutoCalib();
        } else if (e.key === "m" || e.key === "M") {
          startManualCalib();
        }
      } else if (state === "side_select") {
        if (e.key === "q" || e.key === "Q") {
          setState("mode_select");
          return;
        }
        if (e.key === "l" || e.key === "L") {
          handleSideChosen("left");
          return;
        }
        if (e.key === "r" || e.key === "R") {
          handleSideChosen("right");
          return;
        }
        if (e.key === "b" || e.key === "B") {
          handleSideChosen("both");
          return;
        }
      } else if (state === "tracking_mode_select") {
        if (e.key === "q" || e.key === "Q") {
          resetSession();
          return;
        }
        if (e.key === "w" || e.key === "W") {
          setTrackingMode("watcher");
          setState("tracking");
          setShowInfoPopup(true);
        } else if (e.key === "t" || e.key === "T") {
          setTrackingMode("trainer");
          setState("tracking");
          setShowInfoPopup(true);
        } else if (e.key === "s" || e.key === "S") {
          previousStateRef.current = "tracking_mode_select";
          setState("session_end");
        } else if (e.key === " " || e.key === "Enter" || e.key === "c" || e.key === "C") {
          e.preventDefault();
          handleLockOrAdvance();
        }
      } else if (
        state === "auto_calibrate_countdown" ||
        state === "auto_calibrate"
      ) {
        if (e.key === "q" || e.key === "Q") {
          resetSession();
          return;
        }
        if (e.key === "m" || e.key === "M") {
          startManualCalib();
          return;
        }
        if (e.key === " " || e.key === "Enter" || e.key === "c" || e.key === "C") {
          e.preventDefault();
          handleLockOrAdvance();
        }
      } else if (state.startsWith("manual_")) {
        if (e.key === "q" || e.key === "Q") {
          resetSession();
          return;
        }
        if (e.key === "a" || e.key === "A") {
          startAutoCalib();
          return;
        }
        if (e.key === " " || e.key === "Enter" || e.key === "c" || e.key === "C") {
          e.preventDefault();
          handleLockOrAdvance();
        }
      } else if (state === "tracking") {
        if (e.key === "q" || e.key === "Q") {
          setShowRecalibrateModal(true);
          return;
        }
        if (e.key === "w" || e.key === "W") {
          setTrackingMode("watcher");
        } else if (e.key === "t" || e.key === "T") {
          setTrackingMode("trainer");
        } else if (e.key === "f" || e.key === "F") {
          setTrainerSubMode("freestyle");
        } else if (e.key === "p" || e.key === "P") {
          setTrackingMode("trainer");
          setShowPlannedModal(true);
        } else if (e.key === "s" || e.key === "S") {
          previousStateRef.current = "tracking";
          setState("session_end");
        }
      }
    }

    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [state, showPlannedModal, showRecalibrateModal, startAutoCalib, startManualCalib, handleSideChosen, handleLockOrAdvance, resetSession]);

  // per-frame callback: update calibration accumulators and run tracking evaluation
  const onFrame = useCallback(
    (pose: PoseState | null) => {
      latestPoseRef.current = pose;

      // advance countdown -> auto_calibrate
      if (state === "auto_calibrate_countdown") {
        if (performance.now() - countdownStart.current >= CALIB_DELAY * 1000) {
          setState("auto_calibrate");
        }
        return;
      }

      if (state === "auto_calibrate" && pose) {
        if (pose.leftVisible && !isNaN(pose.leftKneeAngle)) {
          autoAnglesL.current.push(pose.leftKneeAngle);
          if (autoAnglesL.current.length > 900) {
            autoAnglesL.current.shift();
          }
          const sorted = [...autoAnglesL.current].sort((a, b) => a - b);
          minL.current = getPercentile(sorted, 3);
          maxL.current = getPercentile(sorted, 97);
        }
        if (pose.rightVisible && !isNaN(pose.rightKneeAngle)) {
          autoAnglesR.current.push(pose.rightKneeAngle);
          if (autoAnglesR.current.length > 900) {
            autoAnglesR.current.shift();
          }
          const sorted = [...autoAnglesR.current].sort((a, b) => a - b);
          minR.current = getPercentile(sorted, 3);
          maxR.current = getPercentile(sorted, 97);
        }
      }

      if (state.startsWith("manual_")) {
        const calibratingLeft =
          state === "manual_min_l" || state === "manual_max_l";
        const calibratingRight =
          state === "manual_min_r" || state === "manual_max_r";

        if (calibratingLeft && pose && pose.leftVisible && !isNaN(pose.leftKneeAngle)) {
          lastConfidentManualL.current = pose.leftKneeAngle;
          manualAnglesL.current.push(pose.leftKneeAngle);
          if (manualAnglesL.current.length > 10) {
            manualAnglesL.current.shift();
          }
        } else if (calibratingLeft) {
          manualAnglesL.current = [];
        }

        if (calibratingRight && pose && pose.rightVisible && !isNaN(pose.rightKneeAngle)) {
          lastConfidentManualR.current = pose.rightKneeAngle;
          manualAnglesR.current.push(pose.rightKneeAngle);
          if (manualAnglesR.current.length > 10) {
            manualAnglesR.current.shift();
          }
        } else if (calibratingRight) {
          manualAnglesR.current = [];
        }
      }

      if (state === "tracking") {
        const tracker = trackerRef.current;
        if (pose === null || !pose.trackingOk) {
          tracker.onTrackingLost();
          feedbackRef.current = null;
        } else {
          const fb = tracker.evaluate(pose);
          feedbackRef.current = fb;

          if (trackingMode === "watcher") {
            hasWatchingDataRef.current = true;
            if (pose.torsoVisible) {
              sessionMaxLean.current = Math.max(sessionMaxLean.current, Math.round(fb.leanDeg));
              sessionMaxLoad.current = Math.max(sessionMaxLoad.current, Math.round(fb.injuredLoad));
            }
          } else {
            hasTrainingDataRef.current = true;
            if (trainerSubMode === "planned") {
              const flexDone = fb.flexRepCount >= plannedTargetReps;
              const extDone = fb.extRepCount >= plannedTargetReps;
              const isComplete = flexDone && extDone;

              if (isComplete) {
                tracker.allowedMovement = "both";
                if (!completionTriggeredRef.current) {
                  completionTriggeredRef.current = true;
                  setIsTrainingCompleteModal(true);
                  setShowPlannedModal(true);
                }
              } else if (plannedPattern === "sequential") {
                if (!flexDone) {
                  tracker.allowedMovement = "flexion";
                } else if (!extDone) {
                  tracker.allowedMovement = "extension";
                }
              } else {
                if (fb.flexRepCount <= fb.extRepCount) {
                  tracker.allowedMovement = "flexion";
                } else {
                  tracker.allowedMovement = "extension";
                }
              }
            } else {
              tracker.allowedMovement = "both";
            }
          }
        }
      }
    },
    [state, trackingMode, trainerSubMode, plannedTargetReps, plannedPattern]
  );

  // hud renderer — draws text on the canvas overlay based on current state.
  const renderHud = useCallback(
    (
      ctx: CanvasRenderingContext2D,
      pose: PoseState | null,
      _width: number,
      height: number
    ) => {
      const anglesValid = pose !== null;
      // account for letterboxing/pillarboxing caused by object-fit: cover on 16:9 container
      const cropTop = Math.max(0, (height - _width * (9 / 16)) / 2);
      const cropLeft = Math.max(0, (_width - height * (16 / 9)) / 2);
      const visibleW = _width - 2 * cropLeft;
      const visibleH = height - 2 * cropTop;

      const hudScale = Math.min(visibleH / 720, visibleW / 1280);
      const fontSize = Math.max(15, Math.round(24 * hudScale));
      const lineGap = Math.round(fontSize * 1.35);

      // Safe top-left origin: always on the left, never clipped off-screen
      const leftX = Math.round(cropLeft + 24 * hudScale);
      let y = Math.round(cropTop + 24 * hudScale);

      if (state === "mode_select") {
        // Presented in welcome pop-up modal; no canvas HUD text needed
      } else if (state === "auto_calibrate_countdown") {
        const elapsed = (performance.now() - countdownStart.current) / 1000;
        const remaining = Math.max(0, Math.ceil(CALIB_DELAY - elapsed));
        drawHudText(
          ctx,
          `Face camera frontal. Calibration begins in ${remaining}s`,
          leftX,
          y,
          "#ffaa00",
          fontSize
        );
      } else if (state === "auto_calibrate") {
        const leftValid = anglesValid && pose.leftVisible && !isNaN(pose.leftKneeAngle);
        const rightValid = anglesValid && pose.rightVisible && !isNaN(pose.rightKneeAngle);

        let autoInstruction = "Move both legs through full ROM.";
        if (!leftValid && !rightValid) {
          autoInstruction += " Ensure legs are visible.";
        } else if (!leftValid) {
          autoInstruction += " Ensure left leg is visible.";
        } else if (!rightValid) {
          autoInstruction += " Ensure right leg is visible.";
        }

        drawHudText(
          ctx,
          autoInstruction,
          leftX,
          y,
          "#ffffff",
          fontSize
        );
        y += lineGap;

        const lLine1 = leftValid
          ? `LEFT:  curr: ${Math.round(pose.leftKneeAngle)}°`
          : "LEFT:  curr: --°";
        const lLine2 = leftValid
          ? minL.current !== null
            ? `rom: ${Math.round(maxL.current! - minL.current)}° (min ${Math.round(minL.current)}° | max ${Math.round(maxL.current!)}°)`
            : "move through ROM"
          : "";

        const rLine1 = rightValid
          ? `RIGHT: curr: ${Math.round(pose.rightKneeAngle)}°`
          : "RIGHT: curr: --°";
        const rLine2 = rightValid
          ? minR.current !== null
            ? `rom: ${Math.round(maxR.current! - minR.current)}° (min ${Math.round(minR.current)}° | max ${Math.round(maxR.current!)}°)`
            : "move through ROM"
          : "";

        drawHudText(ctx, lLine1 + (lLine2 ? ` | ${lLine2}` : ""), leftX, y, "#AC3834", fontSize);
        y += lineGap;
        drawHudText(ctx, rLine1 + (rLine2 ? ` | ${rLine2}` : ""), leftX, y, "#4292C6", fontSize);
        y += lineGap;
      } else if (state === "manual_min_l") {
        const leftValid = anglesValid && pose.leftVisible && !isNaN(pose.leftKneeAngle);
        const instruction = leftValid
          ? "Straighten left leg."
          : "Straighten left leg. Ensure leg is visible.";
        drawHudText(
          ctx,
          instruction,
          leftX,
          y,
          "#ffffff",
          fontSize
        );
        y += lineGap;
        const lStr = leftValid
          ? `LEFT: curr: ${Math.round(pose.leftKneeAngle)}°`
          : "LEFT: curr: --°";
        drawHudText(ctx, lStr, leftX, y, "#AC3834", fontSize);
        if (anglesValid && !pose.isSideAligned) {
          y += lineGap;
          drawHudText(ctx, "Turn 90° sideways to the camera", leftX, y, "#89429b", fontSize);
        }
      } else if (state === "manual_max_l") {
        const leftValid = anglesValid && pose.leftVisible && !isNaN(pose.leftKneeAngle);
        const instruction = leftValid
          ? "Bend left knee."
          : "Bend left knee. Ensure leg is visible.";
        drawHudText(
          ctx,
          instruction,
          leftX,
          y,
          "#ffffff",
          fontSize
        );
        y += lineGap;
        const lStr = leftValid
          ? `LEFT: curr: ${Math.round(pose.leftKneeAngle)}°`
          : "LEFT: curr: --°";
        drawHudText(ctx, lStr, leftX, y, "#AC3834", fontSize);
        if (anglesValid && !pose.isSideAligned) {
          y += lineGap;
          drawHudText(ctx, "Turn 90° sideways to the camera", leftX, y, "#89429b", fontSize);
        }
      } else if (state === "manual_min_r") {
        const rightValid = anglesValid && pose.rightVisible && !isNaN(pose.rightKneeAngle);
        const instruction = rightValid
          ? "Straighten right leg."
          : "Straighten right leg. Ensure leg is visible.";
        drawHudText(
          ctx,
          instruction,
          leftX,
          y,
          "#ffffff",
          fontSize
        );
        y += lineGap;
        const rStr = rightValid
          ? `RIGHT: curr: ${Math.round(pose.rightKneeAngle)}°`
          : "RIGHT: curr: --°";
        drawHudText(ctx, rStr, leftX, y, "#4292C6", fontSize);
        if (anglesValid && !pose.isSideAligned) {
          y += lineGap;
          drawHudText(ctx, "Turn 90° sideways to the camera", leftX, y, "#89429b", fontSize);
        }
      } else if (state === "manual_max_r") {
        const rightValid = anglesValid && pose.rightVisible && !isNaN(pose.rightKneeAngle);
        const instruction = rightValid
          ? "Bend right knee."
          : "Bend right knee. Ensure leg is visible.";
        drawHudText(
          ctx,
          instruction,
          leftX,
          y,
          "#ffffff",
          fontSize
        );
        y += lineGap;
        const rStr = rightValid
          ? `RIGHT: curr: ${Math.round(pose.rightKneeAngle)}°`
          : "RIGHT: curr: --°";
        drawHudText(ctx, rStr, leftX, y, "#4292C6", fontSize);
        if (anglesValid && !pose.isSideAligned) {
          y += lineGap;
          drawHudText(ctx, "Turn 90° sideways to the camera", leftX, y, "#89429b", fontSize);
        }
      } else if (state === "tracking_mode_select") {
        drawHudText(
          ctx,
          "Calibration Complete! Select Tracking Mode:",
          leftX,
          y,
          "#89429b",
          fontSize
        );
        y += lineGap;
        drawHudText(
          ctx,
          "Movement Watcher (Monitors Trunk Lean & Weight Offloading) [W]",
          leftX,
          y,
          "#ffffff",
          fontSize
        );
        y += lineGap;
        drawHudText(
          ctx,
          "Movement Trainer (Target ROM Arcs, Reps & Holds) [T]",
          leftX,
          y,
          "#ffffff",
          fontSize
        );
      } else if (state === "tracking") {
        const tracker = trackerRef.current;
        const sideX = leftX;
        const sideColor = tracker.injuredSide === "left" ? "#AC3834" : "#4292C6";
        const modeTitle = trackingMode === "watcher" ? "Movement Watcher" : "Movement Trainer";
        const modeColor = "#ffffff";

        drawHudText(
          ctx,
          modeTitle,
          sideX,
          y,
          modeColor,
          fontSize
        );
        y += lineGap;

        const fb = feedbackRef.current;

        if (anglesValid && fb && pose) {
          const romPct = fb.rom > 0
            ? Math.max(0, Math.min(100, Math.round(((fb.currentAngle - fb.minAngle) / fb.rom) * 100)))
            : 0;

          if (trackingMode === "watcher") {
            // Movement Watcher Mode: Posture safety, trunk lean, weight offloading
            const angleColor = fb.isViolated ? "#89429b" : sideColor;
            drawHudText(
              ctx,
              `curr: ${Math.round(fb.currentAngle)}° (${romPct}% of ROM) | min: ${Math.round(fb.minAngle)}° | max: ${Math.round(fb.maxAngle)}°`,
              sideX,
              y,
              angleColor,
              fontSize
            );
            y += lineGap;

            if (pose.torsoVisible) {
              drawHudText(
                ctx,
                `load: ${fb.injuredLoad}% injured | ${fb.healthyLoad}% healthy`,
                sideX,
                y,
                "#ffdd44",
                fontSize
              );
              y += lineGap;
              drawHudText(ctx, fb.leanText, sideX, y, fb.leanColor, fontSize);
            } else {
              drawHudText(
                ctx,
                "Trunk lean & load need your torso in frame",
                sideX,
                y,
                "#ffaa00",
                fontSize
              );
            }
          } else {
            // Movement Trainer Mode: Target ROM Arc, Reps, Holds & Safety Disclaimer
            if (!fb.isSideAligned) {
              drawHudText(
                ctx,
                "Turn 90° sideways to the camera",
                sideX,
                y,
                "#89429b",
                fontSize
              );
              y += lineGap;
            }
            if (pose.normalizedLandmarks) {
              ctx.save();
              ctx.translate(_width, 0);
              ctx.scale(-1, 1);
              drawTargetArcGauge(
                ctx,
                pose.normalizedLandmarks,
                _width,
                height,
                tracker.injuredSide,
                fb.currentAngle,
                fb.minAngle,
                fb.maxAngle
              );
              ctx.restore();
            }

            if (trainerSubMode === "planned") {
              const flexDone = fb.flexRepCount >= plannedTargetReps;
              const extDone = fb.extRepCount >= plannedTargetReps;
              const isComplete = flexDone && extDone;

              if (isComplete) {
                drawHudText(
                  ctx,
                  `Planned Routine Complete! (${plannedTargetReps} Flexion + ${plannedTargetReps} Extension reps)`,
                  sideX,
                  y,
                  sideColor,
                  fontSize
                );
                y += lineGap;
              } else if (plannedPattern === "sequential") {
                if (!flexDone) {
                  drawHudText(
                    ctx,
                    `curr: ${Math.round(fb.currentAngle)}° (${romPct}% ROM) | Flex Goal: ${fb.flexRepCount ?? 0} / ${plannedTargetReps} reps | hold: ${fb.holdTime.toFixed(1)}s / ${fb.targetHoldDuration.toFixed(1)}s`,
                    sideX,
                    y,
                    sideColor,
                    fontSize
                  );
                  y += lineGap;
                  drawHudText(
                    ctx,
                    `Bend knee to flexion target & hold ${fb.targetHoldDuration}s. Return past 50% ROM to reset.`,
                    sideX,
                    y,
                    "#ffffff",
                    Math.round(fontSize * 0.85)
                  );
                  y += lineGap;
                } else {
                  drawHudText(
                    ctx,
                    `curr: ${Math.round(fb.currentAngle)}° (${romPct}% ROM) | Ext Goal: ${fb.extRepCount ?? 0} / ${plannedTargetReps} reps | hold: ${fb.holdTime.toFixed(1)}s / ${fb.targetHoldDuration.toFixed(1)}s`,
                    sideX,
                    y,
                    sideColor,
                    fontSize
                  );
                  y += lineGap;
                  drawHudText(
                    ctx,
                    `Flexion Complete! Straighten leg to extension target & hold ${fb.targetHoldDuration}s.`,
                    sideX,
                    y,
                    "#ffffff",
                    Math.round(fontSize * 0.85)
                  );
                  y += lineGap;
                }
              } else {
                // Alternating pattern
                const targetMove = fb.flexRepCount <= fb.extRepCount ? "Flexion" : "Extension";
                drawHudText(
                  ctx,
                  `curr: ${Math.round(fb.currentAngle)}° (${romPct}% ROM) | Flex: ${fb.flexRepCount ?? 0}/${plannedTargetReps} | Ext: ${fb.extRepCount ?? 0}/${plannedTargetReps} | hold: ${fb.holdTime.toFixed(1)}s / ${fb.targetHoldDuration.toFixed(1)}s`,
                  sideX,
                  y,
                  sideColor,
                  fontSize
                );
                y += lineGap;
                drawHudText(
                  ctx,
                  targetMove === "Flexion"
                    ? `Next: Bend knee to flexion target & hold ${fb.targetHoldDuration}s. Return past 50% ROM to reset.`
                    : `Next: Straighten leg to extension target & hold ${fb.targetHoldDuration}s. Return past 50% ROM to reset.`,
                  sideX,
                  y,
                  "#ffffff",
                  Math.round(fontSize * 0.85)
                );
                y += lineGap;
              }
            } else {
              // Freestyle Sub-Mode
              drawHudText(
                ctx,
                `curr: ${Math.round(fb.currentAngle)}° (${romPct}% ROM) | flex reps: ${fb.flexRepCount ?? 0} | ext reps: ${fb.extRepCount ?? 0} | hold: ${fb.holdTime.toFixed(1)}s / ${fb.targetHoldDuration.toFixed(1)}s`,
                sideX,
                y,
                sideColor,
                fontSize
              );
              y += lineGap;
            }
          }
        } else {
          drawHudText(
            ctx,
            `Can't see your ${tracker.injuredSide} leg clearly. Fit hip → toes in frame.`,
            sideX,
            y,
            "#ffffff",
            fontSize
          );
        }
      }
    },
    [state, trackingMode, trainerSubMode, plannedTargetReps, plannedPattern]
  );

  if (errorMessage) {
    return (
      <div className="camera-error glass-card">
        <h3>Model Error</h3>
        <p className="error-text">{errorMessage}</p>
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

  if (state === "loading" || !engineReady) {
    return (
      <div className="loading-screen glass-card">
        <div className="spinner" />
        <p>Loading MediaPipe Pose WASM engine...</p>
        <span style={{ fontSize: "0.85rem", color: "var(--text-muted)" }}>
          Runs locally on your device with WebAssembly
        </span>
      </div>
    );
  }

  if (state === "session_end") {
    const tracker = trackerRef.current;
    const injMin = tracker.injuredSide === "left" ? minL.current : minR.current;
    const injMax = tracker.injuredSide === "left" ? maxL.current : maxR.current;

    // if no real recorded results, reset back to mode selection screen
    if (injMin === null || injMax === null) {
      resetSession();
      return null;
    }

    const injRom = Math.max(0, injMax - injMin);

    return (
      <SessionSummary
        injuredSide={tracker.injuredSide}
        minAngle={Math.round(injMin)}
        maxAngle={Math.round(injMax)}
        rom={Math.round(injRom)}
        bodyLeanMax={Math.round(sessionMaxLean.current)}
        maxLoad={Math.round(sessionMaxLoad.current)}
        flexReps={tracker.flexRepCount}
        extReps={tracker.extRepCount}
        hasWatchingData={hasWatchingDataRef.current}
        hasTrainingData={hasTrainingDataRef.current}
        onNewSession={resetSession}
        onGoBack={() => setState(previousStateRef.current)}
      />
    );
  }

  const isFrontal =
    state.startsWith("auto_calibrate") ||
    state === "mode_select" ||
    state === "side_select" ||
    (state === "tracking" && trackingMode === "watcher");
  const filterSide: "left" | "right" | "all" =
    state === "manual_min_l" || state === "manual_max_l"
      ? "left"
      : state === "manual_min_r" || state === "manual_max_r"
        ? "right"
        : state === "tracking" && trackingMode === "trainer"
          ? trackerRef.current.injuredSide
          : "all";

  const isActive =
    state === "auto_calibrate_countdown" ||
    state === "auto_calibrate" ||
    state.startsWith("manual_") ||
    state === "tracking";

  return (
    <div className="session-view-wrapper">
      {showInfoPopup && (
        <div className="modal-backdrop" onClick={() => setShowInfoPopup(false)}>
          <div
            className="glass-card planned-config-modal"
            onClick={(e) => e.stopPropagation()}
            style={{ position: "relative", textAlign: "left" }}
          >
            <button
              onClick={() => setShowInfoPopup(false)}
              style={{
                position: "absolute",
                top: "1.1rem",
                right: "1.1rem",
                background: "none",
                border: "none",
                color: "var(--text-secondary)",
                fontSize: "1.2rem",
                fontWeight: 600,
                cursor: "pointer",
                lineHeight: 1,
                padding: "0.2rem 0.5rem",
                borderRadius: "4px",
              }}
              aria-label="Close"
            >
              ✕
            </button>

            <h3
              style={{
                marginTop: 0,
                marginBottom: "0.8rem",
                fontSize: "1.15rem",
                fontWeight: 600,
                color: "var(--text-primary)",
              }}
            >
              Movement Trainer Guide
            </h3>

            <div style={{ marginBottom: "1rem", fontSize: "0.88rem", color: "var(--text-secondary)", lineHeight: 1.5 }}>
              <p style={{ margin: "0 0 0.5rem 0" }}>
                <strong style={{ color: "var(--text-primary)" }}>flexion (flex)</strong> = knee bend
              </p>
              <p style={{ margin: "0 0 0.5rem 0" }}>
                <strong style={{ color: "var(--text-primary)" }}>extension (ext)</strong> = leg straighten (50% ROM reset)
              </p>
              <p style={{ margin: 0 }}>
                Return past 50% ROM to reset and count the next rep
              </p>
            </div>

            <div
              style={{
                paddingTop: "0.8rem",
                borderTop: "1px solid var(--border-subtle)",
                fontSize: "0.85rem",
                color: "#89429b",
                fontWeight: 500,
                lineHeight: 1.4,
              }}
            >
              Proceed safely. Sit or use support as recommended by your physical therapist.
            </div>
          </div>
        </div>
      )}

      <CameraView
        engine={engineRef.current}
        isFrontal={isFrontal}
        filterSide={filterSide}
        isActive={isActive}
        onFrame={onFrame}
        renderHud={renderHud}
        onCanvasClick={handleLockOrAdvance}
      />

      {/* on-screen action bar for reliable peripheral & touch control */}
      <div className="session-controls glass-card">
        {state === "mode_select" && (
          <div className="control-info">
            <span>Select calibration mode to start</span>
          </div>
        )}

        {state === "side_select" && (
          <div className="control-button-group">
            <button
              id="side-left-btn"
              className="btn btn-primary"
              style={{ backgroundColor: "#AC3834", borderColor: "#AC3834" }}
              onClick={() => handleSideChosen("left")}
            >
              Left Leg [L]
            </button>
            <button
              id="side-right-btn"
              className="btn btn-primary"
              style={{ backgroundColor: "#4292C6", borderColor: "#4292C6" }}
              onClick={() => handleSideChosen("right")}
            >
              Right Leg [R]
            </button>
            <button
              id="side-both-btn"
              className="btn btn-secondary"
              onClick={() => handleSideChosen("both")}
            >
              Both Legs [B]
            </button>
            <button
              className="btn btn-secondary"
              onClick={() => setState("mode_select")}
            >
              Back [Q]
            </button>
          </div>
        )}

        {state === "auto_calibrate_countdown" && (
          <div className="control-button-group">
            <div className="control-info">
              <span>Get in position facing the camera...</span>
            </div>
            <button
              id="switch-to-manual-btn"
              className="btn btn-secondary"
              onClick={startManualCalib}
            >
              Switch to Manual [M]
            </button>
            <button
              className="btn btn-secondary"
              onClick={resetSession}
            >
              Cancel [Q]
            </button>
          </div>
        )}

        {state === "auto_calibrate" && (
          <div className="control-button-group">
            <button
              id="lock-calib-btn"
              className="btn btn-primary"
              onClick={handleLockOrAdvance}
            >
              Lock Range [Space / Click]
            </button>
            <button
              id="switch-to-manual-btn"
              className="btn btn-secondary"
              onClick={startManualCalib}
            >
              Switch to Manual [M]
            </button>
            <button
              className="btn btn-secondary"
              onClick={resetSession}
            >
              Cancel [Q]
            </button>
          </div>
        )}

        {state.startsWith("manual_") && (
          <div className="control-button-group">
            <button
              id="manual-next-btn"
              className="btn btn-primary"
              onClick={handleLockOrAdvance}
            >
              Lock Angle [Space / Click]
            </button>
            <button
              id="switch-to-auto-btn"
              className="btn btn-secondary"
              onClick={startAutoCalib}
            >
              Switch to Auto [A]
            </button>
            <button
              className="btn btn-secondary"
              onClick={resetSession}
            >
              Cancel [Q]
            </button>
          </div>
        )}

        {state === "tracking_mode_select" && (
          <div className="control-button-group">
            <button
              id="mode-watcher-btn"
              className="btn btn-primary"
              onClick={() => {
                setTrackingMode("watcher");
                setState("tracking");
              }}
            >
              Movement Watcher [W]
            </button>
            <button
              id="mode-trainer-btn"
              className="btn btn-secondary"
              onClick={() => {
                setTrackingMode("trainer");
                setState("tracking");
              }}
            >
              Movement Trainer [T]
            </button>
            <button
              id="goto-summary-btn"
              className="btn btn-secondary"
              onClick={() => {
                previousStateRef.current = "tracking_mode_select";
                setState("session_end");
              }}
            >
              Summary [S]
            </button>
          </div>
        )}

        {state === "tracking" && (
          <div className="control-button-group">
            {trackingMode === "trainer" && (
              <>
                {trainerSubMode === "planned" && (
                  <button
                    id="configure-planned-btn"
                    className="btn btn-secondary"
                    onClick={() => setShowPlannedModal(true)}
                  >
                    Configure ({plannedTargetReps} reps @ {trackerRef.current.targetHoldDuration}s)
                  </button>
                )}
                <button
                  id="switch-submode-btn"
                  className="btn btn-secondary"
                  onClick={() => {
                    if (trainerSubMode === "freestyle") {
                      setShowPlannedModal(true);
                    } else {
                      setTrainerSubMode("freestyle");
                    }
                  }}
                >
                  {trainerSubMode === "freestyle" ? "Planned Routine [P]" : "Freestyle [F]"}
                </button>
              </>
            )}

            <button
              id="switch-mode-btn"
              className="btn btn-secondary"
              onClick={() => {
                setTrackingMode((prev) => (prev === "watcher" ? "trainer" : "watcher"));
              }}
            >
              {trackingMode === "watcher" ? "Switch to Training [T]" : "Switch to Watching [W]"}
            </button>
            <button
              id="recalibrate-btn"
              className="btn btn-secondary"
              onClick={() => setShowRecalibrateModal(true)}
              title="Recalibrate session [Q]"
            >
              Recalibrate [Q]
            </button>
            <button
              id="end-session-btn"
              className="btn btn-primary"
              onClick={() => {
                const tracker = trackerRef.current;
                const injMin = tracker.injuredSide === "left" ? minL.current : minR.current;
                const injMax = tracker.injuredSide === "left" ? maxL.current : maxR.current;
                if (injMin !== null && injMax !== null) {
                  previousStateRef.current = "tracking";
                  setState("session_end");
                } else {
                  resetSession();
                }
              }}
            >
              Summary [S]
            </button>
          </div>
        )}

        {showRecalibrateModal && (
          <div className="modal-backdrop" onClick={() => setShowRecalibrateModal(false)}>
            <div className="glass-card confirm-modal" onClick={(e) => e.stopPropagation()}>
              <h3 style={{ margin: "0 0 1rem 0", fontSize: "0.95rem", fontWeight: 500, color: "var(--text-primary)", textAlign: "center" }}>
                Recalibrate? <span style={{ color: "var(--text-muted)", fontWeight: 400 }}>({recalibrateCountdown}s)</span>
              </h3>
              <div style={{ display: "flex", gap: "0.75rem", justifyContent: "center" }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    setShowRecalibrateModal(false);
                    resetSession();
                  }}
                >
                  Yes [Q]
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setShowRecalibrateModal(false)}
                >
                  No [Esc]
                </button>
              </div>
            </div>
          </div>
        )}

        {showPlannedModal && (
          <div className="modal-backdrop">
            <div className="glass-card planned-config-modal">
              <h3 style={{ marginTop: 0, marginBottom: "0.5rem", fontSize: "1.15rem", fontWeight: 600, color: isTrainingCompleteModal ? "var(--success)" : "var(--text-primary)" }}>
                {isTrainingCompleteModal ? "Congratulations! Training complete." : "Configure Training Plan"}
              </h3>

              {isTrainingCompleteModal && (
                <p style={{ fontSize: "0.88rem", color: "var(--text-secondary)", marginBottom: "1.25rem" }}>
                  You completed your set! Adjust your parameters below to start another routine.
                </p>
              )}

              {plannedInputError && (
                <p className="error-text" style={{ marginBottom: "1rem", color: "var(--danger)", fontSize: "0.88rem" }}>
                  {plannedInputError}
                </p>
              )}

              <div style={{ marginBottom: "1.25rem", textAlign: "left" }}>
                <label style={{ display: "block", marginBottom: "0.4rem", fontSize: "0.88rem", color: "var(--text-secondary)" }}>
                  Movement Order:
                </label>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.6rem" }}>
                  <button
                    type="button"
                    className={`btn ${plannedPattern === "sequential" ? "btn-primary" : "btn-secondary"}`}
                    onClick={() => setPlannedPattern("sequential")}
                    style={{ fontSize: "0.82rem", padding: "0.55rem 0.4rem", width: "100%", justifyContent: "center" }}
                  >
                    Flexion then Extension
                  </button>
                  <button
                    type="button"
                    className={`btn ${plannedPattern === "alternating" ? "btn-primary" : "btn-secondary"}`}
                    onClick={() => setPlannedPattern("alternating")}
                    style={{ fontSize: "0.82rem", padding: "0.55rem 0.4rem", width: "100%", justifyContent: "center" }}
                  >
                    Alternating
                  </button>
                </div>
              </div>

              <div style={{ marginBottom: "1.25rem", textAlign: "left" }}>
                <label style={{ display: "block", marginBottom: "0.4rem", fontSize: "0.88rem", color: "var(--text-secondary)" }}>
                  Target Reps per Movement:
                </label>
                <input
                  type="number"
                  min="1"
                  max="99"
                  step="1"
                  style={{
                    width: "100%",
                    padding: "0.6rem 0.8rem",
                    borderRadius: "6px",
                    border: "1px solid var(--border-subtle)",
                    background: "var(--bg-primary)",
                    color: "var(--text-primary)",
                    fontSize: "0.95rem",
                  }}
                  value={plannedRepInput}
                  onChange={(e) => setPlannedRepInput(e.target.value)}
                />
              </div>

              <div style={{ marginBottom: "1.75rem", textAlign: "left" }}>
                <label style={{ display: "block", marginBottom: "0.4rem", fontSize: "0.88rem", color: "var(--text-secondary)" }}>
                  Hold Duration per Rep (seconds):
                </label>
                <input
                  type="number"
                  min="0.1"
                  max="30"
                  step="0.1"
                  style={{
                    width: "100%",
                    padding: "0.6rem 0.8rem",
                    borderRadius: "6px",
                    border: "1px solid var(--border-subtle)",
                    background: "var(--bg-primary)",
                    color: "var(--text-primary)",
                    fontSize: "0.95rem",
                  }}
                  value={plannedDurationInput}
                  onChange={(e) => setPlannedDurationInput(e.target.value)}
                />
              </div>

              <div style={{ display: "flex", gap: "0.75rem", justifyContent: "flex-end" }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => {
                    setShowPlannedModal(false);
                    setPlannedInputError(null);
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={handleSavePlannedConfig}
                >
                  Start Planned Routine
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Render internal shortcuts modal only if not managed externally */}
        {externalShortcutsOpen === undefined && internalShortcutsOpen && (
          <ShortcutsModal onClose={handleCloseShortcuts} />
        )}

        {state === "mode_select" && !isShortcutsOpen && (
          <ModeSelectModal
            onSelectAuto={startAutoCalib}
            onSelectManual={startManualCalib}
            onOpenShortcuts={handleOpenShortcuts}
          />
        )}

        {state === "side_select" && !isShortcutsOpen && (
          <SideSelectModal
            onSelectSide={handleSideChosen}
            onBack={() => setState("mode_select")}
          />
        )}
      </div>
    </div>
  );
}
