// state machine that manages calibration and live knee tracking flow.
// supports keyboard shortcuts ('a', 'm', 'q', 'w', 't', 'f', 'p', 's', Space, Enter),
// canvas clicks, and on-screen controls.

import { useState, useRef, useCallback, useEffect } from "react";
import { PoseEngine, type PoseState } from "../engine/poseEngine";
import { KinematicsTracker, type TrackingFeedback } from "../engine/kinematicsTracker";
import CameraView from "./CameraView";
import SessionSummary from "./SessionSummary";
import ShortcutsModal from "./ShortcutsModal";
import ModeSelectModal from "./ModeSelectModal";
import SideSelectModal from "./SideSelectModal";
import { drawTargetArcGauge } from "../engine/drawUtils";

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

type PlannedPattern = "sequential" | "alternating";

interface CalibrationFlowProps {
  isShortcutsOpen?: boolean;
  onOpenShortcuts?: () => void;
  onCloseShortcuts?: () => void;
}

interface LiveHudSnapshot {
  hasPose: boolean;
  leftVisible: boolean;
  rightVisible: boolean;
  torsoVisible: boolean;
  trackingOk: boolean;
  leftAngle: number | null;
  rightAngle: number | null;
  minL: number | null;
  maxL: number | null;
  minR: number | null;
  maxR: number | null;
  currentAngle: number | null;
  minAngle: number | null;
  maxAngle: number | null;
  rom: number;
  isViolated: boolean;
  isSideAligned: boolean;
  injuredLoad: number;
  healthyLoad: number;
  leanText: string;
  leanColor: string;
  flexRepCount: number;
  extRepCount: number;
  holdTimeTenth: number;
  targetHoldDuration: number;
}

interface SummarySnapshot {
  injuredSide: "left" | "right";
  minAngle: number;
  maxAngle: number;
  rom: number;
  bodyLeanMax: number;
  maxLoad: number;
  flexReps: number;
  extReps: number;
  hasWatchingData: boolean;
  hasTrainingData: boolean;
}

const CALIB_DELAY = 5; // seconds
const SIDE_COLORS = {
  left: "#AC3834",
  right: "#4292C6",
} as const;

const EMPTY_HUD: LiveHudSnapshot = {
  hasPose: false,
  leftVisible: false,
  rightVisible: false,
  torsoVisible: false,
  trackingOk: false,
  leftAngle: null,
  rightAngle: null,
  minL: null,
  maxL: null,
  minR: null,
  maxR: null,
  currentAngle: null,
  minAngle: null,
  maxAngle: null,
  rom: 0,
  isViolated: false,
  isSideAligned: true,
  injuredLoad: 50,
  healthyLoad: 50,
  leanText: "",
  leanColor: "#4ade80",
  flexRepCount: 0,
  extRepCount: 0,
  holdTimeTenth: 0,
  targetHoldDuration: 1.0,
};

function hudEqual(a: LiveHudSnapshot, b: LiveHudSnapshot): boolean {
  return (
    a.hasPose === b.hasPose &&
    a.leftVisible === b.leftVisible &&
    a.rightVisible === b.rightVisible &&
    a.torsoVisible === b.torsoVisible &&
    a.trackingOk === b.trackingOk &&
    a.leftAngle === b.leftAngle &&
    a.rightAngle === b.rightAngle &&
    a.minL === b.minL &&
    a.maxL === b.maxL &&
    a.minR === b.minR &&
    a.maxR === b.maxR &&
    a.currentAngle === b.currentAngle &&
    a.minAngle === b.minAngle &&
    a.maxAngle === b.maxAngle &&
    a.rom === b.rom &&
    a.isViolated === b.isViolated &&
    a.isSideAligned === b.isSideAligned &&
    a.injuredLoad === b.injuredLoad &&
    a.healthyLoad === b.healthyLoad &&
    a.leanText === b.leanText &&
    a.leanColor === b.leanColor &&
    a.flexRepCount === b.flexRepCount &&
    a.extRepCount === b.extRepCount &&
    a.holdTimeTenth === b.holdTimeTenth &&
    a.targetHoldDuration === b.targetHoldDuration
  );
}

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

export default function CalibrationFlow({
  isShortcutsOpen: externalShortcutsOpen,
  onOpenShortcuts: externalOpenShortcuts,
  onCloseShortcuts: externalCloseShortcuts,
}: CalibrationFlowProps = {}) {
  const [internalShortcutsOpen, setInternalShortcutsOpen] = useState(false);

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

  const engineRef = useRef<PoseEngine>(new PoseEngine());
  const trackerRef = useRef<KinematicsTracker>(new KinematicsTracker("left"));

  const [state, setState] = useState<CalibState>("loading");
  const [trackingMode, setTrackingMode] = useState<TrackingMode>("watcher");
  const [trainerSubMode, setTrainerSubMode] = useState<TrainerSubMode>("freestyle");
  const [injuredSide, setInjuredSide] = useState<"left" | "right">("left");
  const [plannedTargetReps, setPlannedTargetReps] = useState<number>(5);
  const [plannedPattern, setPlannedPattern] = useState<PlannedPattern>("sequential");
  const [targetHoldDuration, setTargetHoldDuration] = useState<number>(1.0);
  const [countdownRemaining, setCountdownRemaining] = useState<number>(CALIB_DELAY);
  const [canLockCalib, setCanLockCalib] = useState<boolean>(false);

  // planned routine & modal pop-up state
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
  const [hud, setHud] = useState<LiveHudSnapshot>(EMPTY_HUD);
  const [summarySnapshot, setSummarySnapshot] = useState<SummarySnapshot | null>(null);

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
  const lastHudRef = useRef<LiveHudSnapshot>(EMPTY_HUD);
  const canLockRef = useRef<boolean>(false);
  const completionTriggeredRef = useRef<boolean>(false);
  const selectedCalibSide = useRef<"left" | "right" | "both">("both");

  // session tracking for summary
  const sessionMaxLean = useRef(0);
  const sessionMaxLoad = useRef(0);
  const hasWatchingDataRef = useRef(false);
  const hasTrainingDataRef = useRef(false);
  const previousStateRef = useRef<CalibState>("tracking");

  const clearAccumulators = useCallback(() => {
    minL.current = maxL.current = minR.current = maxR.current = null;
    autoAnglesL.current = [];
    autoAnglesR.current = [];
    manualAnglesL.current = [];
    manualAnglesR.current = [];
    lastConfidentManualL.current = null;
    lastConfidentManualR.current = null;
    feedbackRef.current = null;
    lastHudRef.current = EMPTY_HUD;
    canLockRef.current = false;
    setCanLockCalib(false);
    setHud(EMPTY_HUD);
    engineRef.current.resetFilters();
  }, []);

  // 5-second auto-dismiss for tracking info popup modal
  useEffect(() => {
    if (!showInfoPopup) return;
    const timer = setTimeout(() => {
      setShowInfoPopup(false);
    }, 5000);
    return () => clearTimeout(timer);
  }, [showInfoPopup]);

  // 5-second auto-closing countdown for recalibration confirmation modal
  useEffect(() => {
    if (!showRecalibrateModal) return;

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

  // auto-calibration countdown timer
  useEffect(() => {
    if (state !== "auto_calibrate_countdown") return;

    const interval = setInterval(() => {
      setCountdownRemaining((prev) => {
        if (prev <= 1) {
          clearInterval(interval);
          setState("auto_calibrate");
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(interval);
  }, [state]);

  // initialize the MediaPipe engine on mount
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

  const openRecalibrateModal = useCallback(() => {
    setRecalibrateCountdown(5);
    setShowRecalibrateModal(true);
  }, []);

  const openPlannedModal = useCallback((isComplete = false) => {
    setIsTrainingCompleteModal(isComplete);
    setPlannedInputError(null);
    setShowPlannedModal(true);
  }, []);

  const enterTracking = useCallback((mode: TrackingMode) => {
    setTrackingMode(mode);
    setState("tracking");
    if (mode === "trainer") {
      setShowInfoPopup(true);
    } else {
      setShowInfoPopup(false);
    }
  }, []);

  const resetSession = useCallback(() => {
    handleCloseShortcuts();
    setShowRecalibrateModal(false);
    setShowInfoPopup(false);
    setShowPlannedModal(false);
    setIsTrainingCompleteModal(false);
    setPlannedInputError(null);
    setSummarySnapshot(null);
    clearAccumulators();
    sessionMaxLean.current = 0;
    sessionMaxLoad.current = 0;
    hasWatchingDataRef.current = false;
    hasTrainingDataRef.current = false;
    trackerRef.current.updateLimits(null, null);
    trackerRef.current.resetRepStats();
    setState("mode_select");
  }, [handleCloseShortcuts, clearAccumulators]);

  const startAutoCalib = useCallback(() => {
    handleCloseShortcuts();
    clearAccumulators();
    setCountdownRemaining(CALIB_DELAY);
    setState("auto_calibrate_countdown");
  }, [handleCloseShortcuts, clearAccumulators]);

  const startManualCalib = useCallback(() => {
    handleCloseShortcuts();
    clearAccumulators();
    setState("side_select");
  }, [handleCloseShortcuts, clearAccumulators]);

  const handleSideChosen = useCallback(
    (side: "left" | "right" | "both") => {
      selectedCalibSide.current = side;
      clearAccumulators();

      if (side === "left") {
        engineRef.current.injuredSide = "left";
        trackerRef.current.injuredSide = "left";
        setInjuredSide("left");
        setState("manual_min_l");
      } else if (side === "right") {
        engineRef.current.injuredSide = "right";
        trackerRef.current.injuredSide = "right";
        setInjuredSide("right");
        setState("manual_min_r");
      } else {
        setState("manual_min_l");
      }
    },
    [clearAccumulators]
  );

  const openSummary = useCallback(
    (fromState: CalibState) => {
      const tracker = trackerRef.current;
      const injMin = tracker.injuredSide === "left" ? minL.current : minR.current;
      const injMax = tracker.injuredSide === "left" ? maxL.current : maxR.current;
      if (injMin === null || injMax === null) {
        resetSession();
        return;
      }

      previousStateRef.current = fromState;
      setShowInfoPopup(false);
      setSummarySnapshot({
        injuredSide: tracker.injuredSide,
        minAngle: Math.round(injMin),
        maxAngle: Math.round(injMax),
        rom: Math.round(Math.max(0, injMax - injMin)),
        bodyLeanMax: Math.round(sessionMaxLean.current),
        maxLoad: Math.round(sessionMaxLoad.current),
        flexReps: tracker.flexRepCount,
        extReps: tracker.extRepCount,
        hasWatchingData: hasWatchingDataRef.current,
        hasTrainingData: hasTrainingDataRef.current,
      });
      setState("session_end");
    },
    [resetSession]
  );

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
    setTargetHoldDuration(roundedDuration);
    trackerRef.current.setTargetHoldDuration(roundedDuration);
    trackerRef.current.resetPlannedStats();
    completionTriggeredRef.current = false;
    setPlannedInputError(null);
    setShowPlannedModal(false);
    setIsTrainingCompleteModal(false);
    setTrainerSubMode("planned");
  }, [plannedRepInput, plannedDurationInput]);

  const finishCalibration = useCallback(
    (side: "left" | "right", injMin: number, injMax: number) => {
      engineRef.current.injuredSide = side;
      engineRef.current.resetFilters();
      trackerRef.current.injuredSide = side;
      trackerRef.current.updateLimits(injMin, injMax);
      setInjuredSide(side);
      sessionMaxLean.current = 0;
      sessionMaxLoad.current = 0;
      canLockRef.current = false;
      setCanLockCalib(false);
      setState("tracking_mode_select");
    },
    []
  );

  // advance / lock step handler (shared by click, on-screen button, and keyboard)
  const handleLockOrAdvance = useCallback(() => {
    if (state === "auto_calibrate") {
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
      const chosenSide = romL < romR ? "left" : "right";
      const injMin = chosenSide === "left" ? minL.current : minR.current;
      const injMax = chosenSide === "left" ? maxL.current : maxR.current;
      finishCalibration(chosenSide, injMin, injMax);
    } else if (state === "manual_min_l") {
      const angle =
        manualAnglesL.current.length >= 8
          ? getMedian(manualAnglesL.current)
          : lastConfidentManualL.current;
      if (angle === null) return;
      minL.current = angle;
      manualAnglesL.current = [];
      lastConfidentManualL.current = null;
      canLockRef.current = false;
      setCanLockCalib(false);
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
      canLockRef.current = false;
      setCanLockCalib(false);

      if (selectedCalibSide.current === "left") {
        if (minL.current === null || maxL.current === null) return;
        finishCalibration("left", minL.current, maxL.current);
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
      canLockRef.current = false;
      setCanLockCalib(false);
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
      canLockRef.current = false;
      setCanLockCalib(false);

      if (selectedCalibSide.current === "right") {
        if (minR.current === null || maxR.current === null) return;
        finishCalibration("right", minR.current, maxR.current);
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
        const chosenSide = romL < romR ? "left" : "right";
        const injMin = chosenSide === "left" ? minL.current : minR.current;
        const injMax = chosenSide === "left" ? maxL.current : maxR.current;
        finishCalibration(chosenSide, injMin, injMax);
      }
    } else if (state === "tracking_mode_select") {
      enterTracking("watcher");
    }
  }, [state, finishCalibration, enterTracking]);

  // keyboard handler for mode selection & step locking
  useEffect(() => {
    function handleKey(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (showPlannedModal) {
        if (e.key === "Escape") {
          e.preventDefault();
          setShowPlannedModal(false);
          setIsTrainingCompleteModal(false);
          setPlannedInputError(null);
        }
        return;
      }

      if (showInfoPopup && e.key === "Escape") {
        e.preventDefault();
        setShowInfoPopup(false);
        return;
      }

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
        } else if (e.key === "a" || e.key === "A") {
          startAutoCalib();
        } else if (e.key === "m" || e.key === "M") {
          startManualCalib();
        }
      } else if (state === "side_select") {
        if (e.key === "q" || e.key === "Q") {
          setState("mode_select");
        } else if (e.key === "l" || e.key === "L") {
          handleSideChosen("left");
        } else if (e.key === "r" || e.key === "R") {
          handleSideChosen("right");
        } else if (e.key === "b" || e.key === "B") {
          handleSideChosen("both");
        }
      } else if (state === "tracking_mode_select") {
        if (e.key === "q" || e.key === "Q") {
          resetSession();
        } else if (e.key === "w" || e.key === "W") {
          enterTracking("watcher");
        } else if (e.key === "t" || e.key === "T") {
          enterTracking("trainer");
        } else if (e.key === "s" || e.key === "S") {
          openSummary("tracking_mode_select");
        } else if (e.key === " " || e.key === "Enter" || e.key === "c" || e.key === "C") {
          e.preventDefault();
          handleLockOrAdvance();
        }
      } else if (state === "auto_calibrate_countdown" || state === "auto_calibrate") {
        if (e.key === "q" || e.key === "Q") {
          resetSession();
        } else if (e.key === "m" || e.key === "M") {
          startManualCalib();
        } else if (e.key === " " || e.key === "Enter" || e.key === "c" || e.key === "C") {
          e.preventDefault();
          handleLockOrAdvance();
        }
      } else if (state.startsWith("manual_")) {
        if (e.key === "q" || e.key === "Q") {
          resetSession();
        } else if (e.key === "a" || e.key === "A") {
          startAutoCalib();
        } else if (e.key === " " || e.key === "Enter" || e.key === "c" || e.key === "C") {
          e.preventDefault();
          handleLockOrAdvance();
        }
      } else if (state === "tracking") {
        if (e.key === "q" || e.key === "Q") {
          openRecalibrateModal();
        } else if (e.key === "w" || e.key === "W") {
          enterTracking("watcher");
        } else if (e.key === "t" || e.key === "T") {
          enterTracking("trainer");
        } else if (e.key === "f" || e.key === "F") {
          setTrainerSubMode("freestyle");
        } else if (e.key === "p" || e.key === "P") {
          setTrackingMode("trainer");
          openPlannedModal(false);
        } else if (e.key === "s" || e.key === "S") {
          openSummary("tracking");
        }
      }
    }

    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [
    state,
    showPlannedModal,
    showInfoPopup,
    showRecalibrateModal,
    startAutoCalib,
    startManualCalib,
    handleSideChosen,
    handleLockOrAdvance,
    enterTracking,
    openSummary,
    openRecalibrateModal,
    openPlannedModal,
    resetSession,
  ]);

  // per-frame callback: update calibration accumulators, tracking evaluation, and HUD snapshot
  const onFrame = useCallback(
    (pose: PoseState | null) => {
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
        const calibratingLeft = state === "manual_min_l" || state === "manual_max_l";
        const calibratingRight = state === "manual_min_r" || state === "manual_max_r";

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
                  openPlannedModal(true);
                }
              } else if (plannedPattern === "sequential") {
                tracker.allowedMovement = !flexDone ? "flexion" : "extension";
              } else {
                tracker.allowedMovement =
                  fb.flexRepCount <= fb.extRepCount ? "flexion" : "extension";
              }
            } else {
              tracker.allowedMovement = "both";
            }
          }
        }
      }

      // update lock button readiness when needed
      let nextCanLock = false;
      if (state === "auto_calibrate") {
        nextCanLock =
          minL.current !== null &&
          maxL.current !== null &&
          minR.current !== null &&
          maxR.current !== null;
      } else if (state === "manual_min_l" || state === "manual_max_l") {
        nextCanLock =
          manualAnglesL.current.length >= 8 || lastConfidentManualL.current !== null;
      } else if (state === "manual_min_r" || state === "manual_max_r") {
        nextCanLock =
          manualAnglesR.current.length >= 8 || lastConfidentManualR.current !== null;
      }
      if (nextCanLock !== canLockRef.current) {
        canLockRef.current = nextCanLock;
        setCanLockCalib(nextCanLock);
      }

      // build display snapshot and only update React state when visible values change
      const fb = state === "tracking" ? feedbackRef.current : null;
      const leftVisible = Boolean(pose && pose.leftVisible && !isNaN(pose.leftKneeAngle));
      const rightVisible = Boolean(pose && pose.rightVisible && !isNaN(pose.rightKneeAngle));

      const nextHud: LiveHudSnapshot = {
        hasPose: pose !== null,
        leftVisible,
        rightVisible,
        torsoVisible: Boolean(pose?.torsoVisible),
        trackingOk: Boolean(pose?.trackingOk),
        leftAngle: leftVisible ? Math.round(pose!.leftKneeAngle) : null,
        rightAngle: rightVisible ? Math.round(pose!.rightKneeAngle) : null,
        minL: minL.current !== null ? Math.round(minL.current) : null,
        maxL: maxL.current !== null ? Math.round(maxL.current) : null,
        minR: minR.current !== null ? Math.round(minR.current) : null,
        maxR: maxR.current !== null ? Math.round(maxR.current) : null,
        currentAngle: fb ? Math.round(fb.currentAngle) : null,
        minAngle: fb ? Math.round(fb.minAngle) : null,
        maxAngle: fb ? Math.round(fb.maxAngle) : null,
        rom: fb ? Math.round(fb.rom) : 0,
        isViolated: fb ? fb.isViolated : false,
        isSideAligned: fb ? fb.isSideAligned : true,
        injuredLoad: fb ? fb.injuredLoad : 50,
        healthyLoad: fb ? fb.healthyLoad : 50,
        leanText: fb ? fb.leanText : "",
        leanColor: fb ? fb.leanColor : "#4ade80",
        flexRepCount: fb ? fb.flexRepCount : 0,
        extRepCount: fb ? fb.extRepCount : 0,
        holdTimeTenth: fb ? Math.round(fb.holdTime * 10) : 0,
        targetHoldDuration: fb ? fb.targetHoldDuration : trackerRef.current.targetHoldDuration,
      };

      if (!hudEqual(lastHudRef.current, nextHud)) {
        lastHudRef.current = nextHud;
        setHud(nextHud);
      }
    },
    [
      state,
      trackingMode,
      trainerSubMode,
      plannedTargetReps,
      plannedPattern,
      openPlannedModal,
    ]
  );

  // canvas renderer — draws only the knee-anchored target arc gauge in trainer mode
  const renderHud = useCallback(
    (
      ctx: CanvasRenderingContext2D,
      pose: PoseState | null,
      width: number,
      height: number
    ) => {
      if (state !== "tracking" || trackingMode !== "trainer") return;
      const fb = feedbackRef.current;
      if (!pose || !pose.trackingOk || !fb || !pose.normalizedLandmarks) return;

      ctx.save();
      ctx.translate(width, 0);
      ctx.scale(-1, 1);
      drawTargetArcGauge(
        ctx,
        pose.normalizedLandmarks,
        width,
        height,
        trackerRef.current.injuredSide,
        fb.currentAngle,
        fb.minAngle,
        fb.maxAngle
      );
      ctx.restore();
    },
    [state, trackingMode]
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

  if (state === "session_end" && summarySnapshot) {
    return (
      <SessionSummary
        injuredSide={summarySnapshot.injuredSide}
        minAngle={summarySnapshot.minAngle}
        maxAngle={summarySnapshot.maxAngle}
        rom={summarySnapshot.rom}
        bodyLeanMax={summarySnapshot.bodyLeanMax}
        maxLoad={summarySnapshot.maxLoad}
        flexReps={summarySnapshot.flexReps}
        extReps={summarySnapshot.extReps}
        hasWatchingData={summarySnapshot.hasWatchingData}
        hasTrainingData={summarySnapshot.hasTrainingData}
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
          ? injuredSide
          : "all";

  const isActive =
    state === "auto_calibrate_countdown" ||
    state === "auto_calibrate" ||
    state.startsWith("manual_") ||
    state === "tracking";

  const canClickCamera =
    state === "auto_calibrate" ||
    state.startsWith("manual_") ||
    state === "tracking_mode_select";

  const sideColor = SIDE_COLORS[injuredSide];
  const romPct =
    hud.rom > 0 && hud.currentAngle !== null && hud.minAngle !== null
      ? Math.max(0, Math.min(100, Math.round(((hud.currentAngle - hud.minAngle) / hud.rom) * 100)))
      : 0;
  const holdStr = (hud.holdTimeTenth / 10).toFixed(1);
  const targetHoldStr = hud.targetHoldDuration.toFixed(1);

  const renderHudOverlay = () => {
    if (state === "auto_calibrate_countdown") {
      return (
        <div className="camera-hud-overlay">
          <div className="hud-line hud-warn">
            Face the camera · starting in {countdownRemaining}s
          </div>
          <div className="hud-subline">
            Step back so both legs are clearly in view
          </div>
        </div>
      );
    }

    if (state === "auto_calibrate") {
      const bothVisible = hud.leftVisible && hud.rightVisible;
      return (
        <div className="camera-hud-overlay">
          <div className="hud-line">
            {bothVisible
              ? "Bend and straighten both legs through your full range"
              : "Keep both legs in view and move through your full range"}
          </div>
          <div className="hud-metric-row">
            <span className="hud-side-label">
              <span className="hud-side-dot" style={{ backgroundColor: SIDE_COLORS.left }} />
              <span>Left</span>
            </span>
            {hud.leftVisible && hud.leftAngle !== null ? (
              <span>
                {hud.leftAngle}°
                {hud.minL !== null && hud.maxL !== null ? (
                  <span className="hud-muted">
                    {" "}
                    · ROM {Math.max(0, hud.maxL - hud.minL)}° ({hud.minL}°–{hud.maxL}°)
                  </span>
                ) : (
                  <span className="hud-muted"> · collecting range</span>
                )}
              </span>
            ) : (
              <span>--</span>
            )}
          </div>
          <div className="hud-metric-row">
            <span className="hud-side-label">
              <span className="hud-side-dot" style={{ backgroundColor: SIDE_COLORS.right }} />
              <span>Right</span>
            </span>
            {hud.rightVisible && hud.rightAngle !== null ? (
              <span>
                {hud.rightAngle}°
                {hud.minR !== null && hud.maxR !== null ? (
                  <span className="hud-muted">
                    {" "}
                    · ROM {Math.max(0, hud.maxR - hud.minR)}° ({hud.minR}°–{hud.maxR}°)
                  </span>
                ) : (
                  <span className="hud-muted"> · collecting range</span>
                )}
              </span>
            ) : (
              <span>--</span>
            )}
          </div>
        </div>
      );
    }

    if (state.startsWith("manual_")) {
      const isLeft = state === "manual_min_l" || state === "manual_max_l";
      const isMin = state === "manual_min_l" || state === "manual_min_r";
      const visible = isLeft ? hud.leftVisible : hud.rightVisible;
      const angle = isLeft ? hud.leftAngle : hud.rightAngle;
      const label = isLeft ? "Left" : "Right";
      const dotColor = isLeft ? SIDE_COLORS.left : SIDE_COLORS.right;

      const instruction = visible
        ? isMin
          ? `Straighten your ${label.toLowerCase()} leg sideways to the camera`
          : `Bend your ${label.toLowerCase()} knee as far as comfortable`
        : `Turn sideways and keep your ${label.toLowerCase()} leg in view`;

      return (
        <div className="camera-hud-overlay">
          <div className="hud-line">{instruction}</div>
          <div className="hud-metric-row">
            <span className="hud-side-label">
              <span className="hud-side-dot" style={{ backgroundColor: dotColor }} />
              <span>{label} knee</span>
            </span>
            <span>{visible && angle !== null ? `${angle}°` : "--"}</span>
          </div>
        </div>
      );
    }

    if (state === "tracking_mode_select") {
      return (
        <div className="camera-hud-overlay">
          <div className="hud-line hud-accent">Calibration complete</div>
          <div className="hud-subline">
            Watcher [W] — monitors trunk lean and weight balance
          </div>
          <div className="hud-subline">
            Trainer [T] — guides reps, holds, and target range
          </div>
        </div>
      );
    }

    if (state === "tracking") {
      const modeTitle =
        trackingMode === "watcher" ? "Movement Watcher" : "Movement Trainer";
      const trackingReady = hud.hasPose && hud.trackingOk && hud.currentAngle !== null;
      const hasLeftCalib = hud.minL !== null && hud.maxL !== null;
      const hasRightCalib = hud.minR !== null && hud.maxR !== null;

      return (
        <div className="camera-hud-overlay">
          <div className="hud-title-row">
            <span>{modeTitle}</span>
            <span className="hud-side-label hud-muted" style={{ fontSize: "0.85em" }}>
              <span className="hud-side-dot" style={{ backgroundColor: sideColor }} />
              {injuredSide} leg
            </span>
          </div>

          {(hasLeftCalib || hasRightCalib) && (
            <div className="hud-metric-row hud-subline">
              {hasLeftCalib && (
                <span className="hud-side-label">
                  <span className="hud-side-dot" style={{ backgroundColor: SIDE_COLORS.left }} />
                  <span>
                    Left min {hud.minL}° · max {hud.maxL}°
                  </span>
                </span>
              )}
              {hasRightCalib && (
                <span className="hud-side-label">
                  <span className="hud-side-dot" style={{ backgroundColor: SIDE_COLORS.right }} />
                  <span>
                    Right min {hud.minR}° · max {hud.maxR}°
                  </span>
                </span>
              )}
            </div>
          )}

          {!trackingReady ? (
            <div className="hud-subline">
              Keep your {injuredSide} leg clearly in view
            </div>
          ) : trackingMode === "watcher" ? (
            <>
              <div
                className="hud-line"
                style={{ color: hud.isViolated ? "#89429b" : "#ffffff" }}
              >
                Knee: {hud.currentAngle}°{" "}
                <span className="hud-muted">({romPct}% ROM)</span>
              </div>
              {hud.torsoVisible ? (
                <>
                  <div className="hud-line" style={{ color: "#fde047" }}>
                    Balance: {hud.injuredLoad}% injured · {hud.healthyLoad}% healthy
                  </div>
                  <div className="hud-line" style={{ color: hud.leanColor }}>
                    {hud.leanText}
                  </div>
                </>
              ) : (
                <div className="hud-subline hud-warn">
                  Keep torso in view for balance and trunk lean
                </div>
              )}
            </>
          ) : (
            <>
              {!hud.isSideAligned && (
                <div className="hud-line hud-accent">
                  Turn sideways to the camera
                </div>
              )}

              {trainerSubMode === "planned" ? (
                hud.flexRepCount >= plannedTargetReps &&
                hud.extRepCount >= plannedTargetReps ? (
                  <div className="hud-line" style={{ color: "#4ade80" }}>
                    Routine complete ({plannedTargetReps} flex + {plannedTargetReps} ext)
                  </div>
                ) : plannedPattern === "sequential" ? (
                  hud.flexRepCount < plannedTargetReps ? (
                    <>
                      <div className="hud-line">
                        {hud.currentAngle}° ({romPct}% ROM) · Flexion {hud.flexRepCount}/{plannedTargetReps} · Hold {holdStr}s / {targetHoldStr}s
                      </div>
                      <div className="hud-subline">
                        Bend knee to target, hold {targetHoldStr}s, then return halfway
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="hud-line">
                        {hud.currentAngle}° ({romPct}% ROM) · Extension {hud.extRepCount}/{plannedTargetReps} · Hold {holdStr}s / {targetHoldStr}s
                      </div>
                      <div className="hud-subline">
                        Straighten leg to target, hold {targetHoldStr}s, then return halfway
                      </div>
                    </>
                  )
                ) : (
                  <>
                    <div className="hud-line">
                      {hud.currentAngle}° ({romPct}% ROM) · Flex {hud.flexRepCount}/{plannedTargetReps} · Ext {hud.extRepCount}/{plannedTargetReps} · Hold {holdStr}s / {targetHoldStr}s
                    </div>
                    <div className="hud-subline">
                      Next:{" "}
                      {hud.flexRepCount <= hud.extRepCount
                        ? "bend knee"
                        : "straighten leg"}{" "}
                      to target and hold {targetHoldStr}s
                    </div>
                  </>
                )
              ) : (
                <div className="hud-line">
                  {hud.currentAngle}° ({romPct}% ROM) · Flex {hud.flexRepCount} · Ext {hud.extRepCount} · Hold {holdStr}s / {targetHoldStr}s
                </div>
              )}
            </>
          )}
        </div>
      );
    }

    return null;
  };

  return (
    <div className="session-view-wrapper">
      <CameraView
        engineRef={engineRef}
        isFrontal={isFrontal}
        filterSide={filterSide}
        isActive={isActive}
        canClick={canClickCamera}
        onFrame={onFrame}
        renderHud={renderHud}
        onCanvasClick={handleLockOrAdvance}
      >
        {renderHudOverlay()}
      </CameraView>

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
              style={{ backgroundColor: SIDE_COLORS.left, borderColor: SIDE_COLORS.left }}
              onClick={() => handleSideChosen("left")}
            >
              Left Leg [L]
            </button>
            <button
              id="side-right-btn"
              className="btn btn-primary"
              style={{ backgroundColor: SIDE_COLORS.right, borderColor: SIDE_COLORS.right }}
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
              disabled={!canLockCalib}
              title={
                canLockCalib
                  ? "Lock range and continue"
                  : "Move both legs in view to capture range"
              }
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
              disabled={!canLockCalib}
              title={
                canLockCalib
                  ? "Lock angle and continue"
                  : "Keep the target leg steady in view to capture"
              }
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
              onClick={() => enterTracking("watcher")}
            >
              Movement Watcher [W]
            </button>
            <button
              id="mode-trainer-btn"
              className="btn btn-secondary"
              onClick={() => enterTracking("trainer")}
            >
              Movement Trainer [T]
            </button>
            <button
              id="goto-summary-btn"
              className="btn btn-secondary"
              onClick={() => openSummary("tracking_mode_select")}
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
                    onClick={() => openPlannedModal(false)}
                  >
                    Configure ({plannedTargetReps} reps @ {targetHoldDuration}s)
                  </button>
                )}
                <button
                  id="switch-submode-btn"
                  className="btn btn-secondary"
                  onClick={() => {
                    if (trainerSubMode === "freestyle") {
                      openPlannedModal(false);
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
              onClick={() =>
                enterTracking(trackingMode === "watcher" ? "trainer" : "watcher")
              }
            >
              {trackingMode === "watcher" ? "Switch to Training [T]" : "Switch to Watching [W]"}
            </button>
            <button
              id="recalibrate-btn"
              className="btn btn-secondary"
              onClick={openRecalibrateModal}
              title="Recalibrate session [Q]"
            >
              Recalibrate [Q]
            </button>
            <button
              id="end-session-btn"
              className="btn btn-primary"
              onClick={() => openSummary("tracking")}
            >
              Summary [S]
            </button>
          </div>
        )}
      </div>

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
                <strong style={{ color: "var(--text-primary)" }}>Flexion</strong> — bend knee to target
              </p>
              <p style={{ margin: "0 0 0.5rem 0" }}>
                <strong style={{ color: "var(--text-primary)" }}>Extension</strong> — straighten leg to target
              </p>
              <p style={{ margin: 0 }}>
                Return past 50% of your range between reps to reset and count the next one.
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
                  setIsTrainingCompleteModal(false);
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
  );
}
