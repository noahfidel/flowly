import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Animated, PanResponder, Pressable, View, type GestureResponderEvent } from "react-native";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { taskTypeLabels, type Review, type Task } from "../shared/model";
import { AiMark, Dot, IconButton, Label, font, radius, relativeTime, space, tint, touch, useTheme, noFocusRing } from "./ui";
import { stateColors } from "./state-colors";
import { TypeIcon, WorkspaceIcon, priorityAccent, workspaceLabel, workspaceLabels } from "./status";
import { dragThreshold, type Point } from "./geometry";
import type { SessionAttentionSummary } from "../shared/session-attention";
import { motionDuration, useMotionValue, useReducedMotion } from "./motion";
import { RunningDots } from "./running-motion";
import { useCardOutput, type CardOutput, type OutputSession } from "./card-output";
import { eventPoint, menuHandlers, useMenuOpener, type MenuEntry } from "./context-menu";
import { shallowEqual } from "./stable";
import { isMouseDoubleClick } from "./double-click";
import { t, tn } from "../shared/i18n";
import type { WorkpadSignal } from "../shared/workpad";
import { activityLines, cardFooter, defaultCardDisplay, type CardDisplay, type CardFooter, type CardFooterItem, type CardWorkspace } from "../shared/card-display";
import { taskCardLabel, workpadText } from "./card-label";
import { BrandIcon } from "./brand-icons";
import { reviewing, visibleReview } from "../shared/auto-review";
import { Collapse } from "./disclosure";
import { reviewIcon, reviewLabel } from "./task-review";
import { reviewProgress } from "../shared/auto-review";
import type { ConnectorFamily } from "../shared/connectors";
import { umbrellaChipText } from "../shared/umbrella";

export type CardDrag = {
  start(task: Task, point: Point): void;
  move(point: Point): void;
  end(point: Point): void;
  cancel(): void;
};

type TaskCardProps = Parameters<typeof TaskCard>[0];

export type LiveTaskCardProps = Omit<TaskCardProps, "output" | "menu" | "onOpen" | "onOpenSession" | "onActions" | "onOpenWorkspace"> & {
  outputSession?: OutputSession | null;
  /** Stable handlers shared by all cards; they receive the card's task (PERFORMANCE-SPEC §3). */
  onOpen(task: Task): void;
  /** Mouse double click on the card: also open its active session (board, desktop layout only). */
  onOpenSession?(task: Task): void;
  onActions(task: Task, at: Point): void;
  /** Absent when the host cannot open workspaces; used only while the card's workspace is available. */
  onOpenWorkspace?(task: Task): void;
  menuFor?(task: Task): MenuEntry[];
};

/** Derived props arrive as fresh objects each board render; compare their content. */
const contentProps = new Set(["summary", "progress", "outputSession", "workpad", "display"]);
function sameLiveCard(a: LiveTaskCardProps, b: LiveTaskCardProps) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof LiveTaskCardProps>;
  for (const key of keys) {
    if (Object.is(a[key], b[key])) continue;
    if (contentProps.has(key) && shallowEqual(a[key], b[key])) continue;
    return false;
  }
  return true;
}

/**
 * TaskCard that loads its latest agent output while mounted. Memoized: a board
 * re-render (live agent updates, polls) only re-renders cards whose own data
 * changed.
 */
export const LiveTaskCard = memo(function LiveTaskCard({
  outputSession,
  onOpen: openTask,
  onOpenSession: openTaskSession,
  onActions: taskActions,
  onOpenWorkspace: openTaskWorkspace,
  menuFor,
  ...props
}: LiveTaskCardProps) {
  const { task } = props;
  // Only fetch the output when the activity line can show it (CARD-DISPLAY-SPEC §3).
  const wantsOutput = activityLines(props.display?.activity ?? "auto", !!props.progress?.state, true).output;
  const output = useCardOutput(props.available && wantsOutput ? outputSession : null, task.id);
  const openMenu = useMenuOpener();
  const menu = useMemo(
    () => (menuFor ? menuHandlers(openMenu, task.title, () => menuFor(task)) : undefined),
    [openMenu, menuFor, task],
  );
  const onOpen = useCallback(() => openTask(task), [openTask, task]);
  const onOpenSession = useCallback(() => openTaskSession?.(task), [openTaskSession, task]);
  const onActions = useCallback((event: GestureResponderEvent) => taskActions(task, eventPoint(event)), [taskActions, task]);
  const onOpenWorkspace = useCallback(() => openTaskWorkspace?.(task), [openTaskWorkspace, task]);
  return (
    <TaskCard
      {...props}
      output={output}
      menu={menu}
      onOpen={onOpen}
      onOpenSession={openTaskSession ? onOpenSession : undefined}
      onActions={onActions}
      onOpenWorkspace={openTaskWorkspace && props.available ? onOpenWorkspace : undefined}
    />
  );
}, sameLiveCard);

export function TaskCard({
  task,
  selected,
  legacy,
  available,
  workspace = null,
  lane,
  wrapped = false,
  running,
  subagents = 0,
  sessions,
  summary,
  summaryState = "ready",
  output,
  progress,
  questions = 0,
  ideas = 0,
  externalKey = "",
  externalFamily,
  umbrella = "",
  workpad = null,
  waiting = 0,
  waitingTitles = "",
  attentionSnoozed = false,
  projectLabel = "",
  display = defaultCardDisplay,
  details = false,
  flash = false,
  dragging,
  dragActive = false,
  disabled,
  drag,
  onOpen,
  onOpenSession,
  onActions,
  onOpenWorkspace,
  menu,
}: {
  task: Task;
  selected: boolean;
  legacy: boolean;
  available: boolean;
  /** Worktree or local, while the workspace is live (CARD-DISPLAY-SPEC §8). */
  workspace?: CardWorkspace | null;
  /** The lane's display name for the accessible name (UI-UX-SPEC §2, automation names). */
  lane?: string;
  /** Done/Cancelled and wrapped up: its workspace is archived on purpose, not missing. */
  wrapped?: boolean;
  running: number;
  /** Running subagents of the card's sessions (SUBAGENTS-SPEC §10): the card runs while they work. */
  subagents?: number;
  sessions: number;
  summary?: SessionAttentionSummary;
  summaryState?: "ready" | "loading" | "stale" | "unavailable";
  output?: CardOutput | null;
  /** Latest progress summary state (TASK-SUMMARY-SPEC). */
  progress?: { state: string; at: string } | null;
  /** Open agent questions awaiting the user's reply. */
  questions?: number;
  /** Open ideas proposed on this card (IDEAS-SPEC §5.1). */
  ideas?: number;
  /** Ticket, issue or PR inputs, e.g. "SHOPSR-123", "repo!34 +2" (CONNECTORS-SPEC §2); key only, never the status. */
  externalKey?: string;
  /** The first item's service, for its logo (CONNECTORS-SPEC §8.3). */
  externalFamily?: ConnectorFamily;
  /** The title of the card's umbrella ("" none, or not known yet); the chip shows it with the card's role (UMBRELLA-SPEC §7). */
  umbrella?: string;
  /** The workpad's checks or delivery state (WORKPAD-SPEC §6.1). */
  workpad?: WorkpadSignal | null;
  /** Unresolved cards this one is blocked by, and their titles (CARD-LINKS-SPEC §5.1). */
  waiting?: number;
  waitingTitles?: string;
  /** Snoozed in either Attention list; its signals still show (ATTENTION-DISMISS-SPEC, Card and sidebar). */
  attentionSnoozed?: boolean;
  /** The card's project name, shown only on the All projects board (ALL-PROJECTS-SPEC §3). */
  projectLabel?: string;
  /** Which fields show (CARD-DISPLAY-SPEC); the accessibility label always lists everything. */
  display?: CardDisplay;
  /** Always show the hover row (the Settings → Cards preview, CARD-DISPLAY-SPEC §3). */
  details?: boolean;
  /** Briefly emphasize a card whose status just changed (often an automatic move). */
  flash?: boolean;
  dragging?: boolean;
  /** Some card on the board is being dragged: no hover row anywhere, so lanes keep their height (CARD-DISPLAY-SPEC §2.2). */
  dragActive?: boolean;
  disabled?: boolean;
  drag?: CardDrag;
  onOpen(): void;
  /** A mouse double click also opens the card's active session; the first click still opens the card at once. */
  onOpenSession?(): void;
  /** The press opens the card's menu at the press point. */
  onActions(event: GestureResponderEvent): void;
  /** Shows the Open workspace button under the actions button (CARD-DISPLAY-SPEC §7). */
  onOpenWorkspace?(): void;
  /** Context-menu handlers (right-click / long-press) for the card body. */
  menu?: object;
}) {
  const { colors } = useTheme();
  const outputTime = output ? relativeTime(output.at) : "";
  // No fade on mount: the list's own reveal covers navigation, and N mount
  // animations per lane switch competed with it.
  const opacity = useMotionValue(dragging ? 0.45 : 1);
  const [hovered, setHovered] = useState(false),
    [focused, setFocused] = useState(false);
  // Quick in, slow out: noticeable without holding attention.
  const flashOpacity = useMotionValue(flash ? 1 : 0, flash ? motionDuration.forward : 900);
  // The overlay exists only while it shows (and during its fade-out).
  const [flashShown, setFlashShown] = useState(flash);
  useEffect(() => {
    if (flash) return setFlashShown(true);
    const timer = setTimeout(() => setFlashShown(false), 1000);
    return () => clearTimeout(timer);
  }, [flash]);
  const current = useRef({ task, drag, disabled });
  current.current = { task, drag, disabled };
  const suppressUntil = useRef(0);
  const activeDrag = useRef(false);
  const mousePress = useRef(false);
  const lastPointer = useRef<string | null>(null);
  useEffect(
    () => () => {
      if (activeDrag.current) current.current.drag?.cancel();
    },
    [],
  );
  const [pan] = useState(() =>
    PanResponder.create({
      onMoveShouldSetPanResponderCapture: (_e, g) =>
        !!current.current.drag &&
        !current.current.disabled &&
        mousePress.current &&
        Math.hypot(g.dx, g.dy) >= dragThreshold,
      onPanResponderGrant: (e) => {
        if (!mousePress.current || current.current.disabled) return;
        activeDrag.current = true;
        suppressUntil.current = Date.now() + 500;
        current.current.drag?.start(current.current.task, {
          x: e.nativeEvent.pageX,
          y: e.nativeEvent.pageY,
        });
      },
      onPanResponderMove: (_e, g) => {
        if (activeDrag.current)
          current.current.drag?.move({ x: g.moveX, y: g.moveY });
      },
      onPanResponderRelease: (e) => {
        mousePress.current = false;
        if (!activeDrag.current) return;
        activeDrag.current = false;
        suppressUntil.current = Date.now() + 250;
        current.current.drag?.end({
          x: e.nativeEvent.pageX,
          y: e.nativeEvent.pageY,
        });
      },
      onPanResponderTerminationRequest: () => false,
      onPanResponderTerminate: () => {
        mousePress.current = false;
        if (!activeDrag.current) return;
        activeDrag.current = false;
        current.current.drag?.cancel();
      },
    }),
  );
  const signals = summaryState === "ready" || summaryState === "stale" ? summary : undefined;
  const showActions = !drag || touch || hovered || selected;
  const actionSize = touch ? 40 : 26;
  const accent = display.priority ? priorityAccent(colors, task.priority) : null;
  const lines = activityLines(display.activity, !!progress?.state, !!output);
  // A session or one of its subagents is working: the card edge carries a slow marquee (MOTION-SPEC, running state;
  // SUBAGENTS-SPEC §10).
  const live = running > 0 || subagents > 0 || !!(signals?.running || signals?.starting);
  const review = visibleReview(task);
  const footer = cardFooter({
    questions,
    available,
    wrapped,
    summaryState,
    summary,
    running,
    subagents,
    sessions,
    waiting,
    archived: !!task.archivedAt,
    legacy,
    review: review ?? null,
    sessionsShown: display.sessions,
    snoozed: attentionSnoozed,
  });
  // The hover row (CARD-DISPLAY-SPEC §2.2): desktop only, while the card is pointed at or selected; never during a drag.
  // Not on focus: a click focuses the card and would keep the row open.
  const factProps: CardFactsProps = { task, workspace, umbrella, workpad, ideas, sessions: footer.sessions, display };
  const factsOpen = (details || (!touch && !dragActive && !dragging && (hovered || selected))) && cardHasFacts(factProps);
  const facts = <CardFacts {...factProps} />;
  const showProgress = lines.progress && !!progress;
  const showOutput = lines.output && !!output;
  // The row takes the last activity line's place, so the card keeps its height. The preview (`details`) shows it as an
  // extra line instead, so the Activity line choice stays visible there.
  const swap = factsOpen && !details && (showProgress || showOutput);
  return (
    <Animated.View
      {...(drag && !disabled ? pan.panHandlers : {})}
      onPointerEnter={drag || !touch ? () => setHovered(true) : undefined}
      onPointerLeave={drag || !touch ? () => setHovered(false) : undefined}
      onPointerDown={(e) => {
        const pointerType = e.nativeEvent.pointerType;
        lastPointer.current = typeof pointerType === "string" && pointerType ? pointerType : null;
        if (drag) mousePress.current = pointerType === "mouse" && e.nativeEvent.button === 0;
      }}
      onPointerUp={
        drag
          ? () => {
              mousePress.current = false;
            }
          : undefined
      }
      onPointerCancel={
        drag
          ? () => {
              mousePress.current = false;
              if (activeDrag.current) {
                activeDrag.current = false;
                current.current.drag?.cancel();
              }
            }
          : undefined
      }
      style={{
        borderWidth: 1,
        borderColor: selected
          ? colors.accent
          : hovered
            ? tint(colors.foregroundMuted, 0.45)
            : colors.border,
        borderRadius: radius.lg,
        backgroundColor: colors.surface0,
        opacity,
      }}
    >
      {live && <RunningDots radius={radius.lg - 1} color={stateColors(colors).running} seed={task.id} />}
      <Pressable
        accessibilityRole="button"
        testID={`card-${task.id}`}
        accessibilityLabel={taskCardLabel({
          title: task.title,
          lane,
          questions,
          ideas,
          waiting,
          waitingTitles,
          progress: progress ?? null,
          workpad: workpad ?? null,
          review: task.review && visibleReview(task) ? reviewLabel(task.review) : "",
          attentionSnoozed,
          priority: task.priority,
          type: task.type,
          workspace: workspace ? workspaceLabel(workspace) : "",
          archivedAt: task.archivedAt,
          legacy,
          summaryState,
          summary,
          subagents,
          available,
          running,
          sessions,
          output: output ?? null,
          outputTime,
        })}
        {...(menu || {})}
        accessibilityHint={
          drag
            ? t("Drag this card with the mouse or open task actions to change status.")
            : t("Open details and agent sessions.")
        }
        onPress={(event) => {
          if (Date.now() >= suppressUntil.current) {
            onOpen();
            if (onOpenSession && isMouseDoubleClick(event?.nativeEvent as { detail?: unknown; pointerType?: unknown } | undefined, lastPointer.current)) onOpenSession();
          }
        }}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        style={({ pressed }) => ({ ...noFocusRing,
          paddingHorizontal: space[3],
          paddingTop: space[2] + 2,
          paddingBottom: space[2] + 2,
          paddingRight: space[3] + 24,
          // The action column (actions, then Open workspace) never hangs below the card.
          minHeight: onOpenWorkspace ? 2 * actionSize + 8 : undefined,
          gap: space[2],
          opacity: pressed ? 0.8 : 1,
          // No browser focus ring; focus is shown with the card's own accent border.
          outlineStyle: "none",
        }) as never}
      >
        <View>
          {!!projectLabel && (
            // All projects board only (ALL-PROJECTS-SPEC §3): the card's project, so cards can be told apart.
            <View style={{ flexDirection: "row", alignItems: "center", gap: 3, minWidth: 0, marginBottom: 2 }}>
              <Icon name="Folder" size={12} color={colors.foregroundMuted} />
              <View style={{ flexShrink: 1, minWidth: 0 }}>
                <Label size={font.xs} muted lines={1} selectable={false}>{projectLabel}</Label>
              </View>
            </View>
          )}
          <Label medium size={font.base} lines={3} selectable={false}>
            {task.title}
          </Label>
          {/* No activity line to stand in for: the hover row opens under the title. */}
          {!showProgress && !showOutput && !details && (
            <Collapse open={factsOpen} id={`${task.id}:facts`} style={{ paddingTop: space[2] }}>
              {facts}
            </Collapse>
          )}
        </View>
        {showProgress && (swap && !showOutput ? facts : <ProgressLine state={progress!.state} time={relativeTime(progress!.at)} />)}
        {showOutput && (swap ? facts : <OutputLine output={output!} time={outputTime} />)}
        {details && factsOpen && facts}
        <CardFooterRow footer={footer} review={review} externalKey={display.external ? externalKey : ""} externalFamily={externalFamily} />
      </Pressable>
      <ReviewStrip taskId={task.id} review={task.review} running={reviewing(task)} />
      {accent && (
        // Urgent/High: a stripe down the left edge, readable from across the board.
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            top: -1,
            bottom: -1,
            left: -1,
            width: 4,
            borderTopLeftRadius: radius.lg,
            borderBottomLeftRadius: radius.lg,
            backgroundColor: accent,
          }}
        />
      )}
      {flashShown && (
        <Animated.View
          pointerEvents="none"
          style={{
            position: "absolute",
            top: -1,
            left: -1,
            right: -1,
            bottom: -1,
            borderRadius: radius.lg + 1,
            borderWidth: 1.5,
            borderColor: colors.accent,
            backgroundColor: tint(colors.accent, 0.06),
            opacity: flashOpacity,
          }}
        />
      )}
      <View
        style={{ position: "absolute", top: 4, right: 4, opacity: showActions ? 1 : 0 }}
        onPointerDown={
          drag
            ? (e) => {
                mousePress.current = false;
                e.stopPropagation();
              }
            : undefined
        }
      >
        <IconButton
          icon="Ellipsis"
          size={actionSize}
          label={t("Actions for {title}", { title: task.title })}
          onPress={onActions}
        />
        {onOpenWorkspace && (
          <IconButton
            icon="ArrowUpRight"
            size={actionSize}
            label={t("Open workspace for {title}", { title: task.title })}
            onPress={onOpenWorkspace}
          />
        )}
      </View>
    </Animated.View>
  );
}

function ProgressLine({ state, time }: { state: string; time: string }) {
  return (
    // One line on the board; the drawer's Progress section shows it in full. The AI mark: a model wrote it.
    <View style={{ flexDirection: "row", alignItems: "center", gap: space[1.5], minWidth: 0 }}>
      <AiMark size={12} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Label size={font.sm} lines={1} selectable={false}>
          {state}
        </Label>
      </View>
      {!!time && (
        <View style={{ flexShrink: 0 }}>
          <Label muted size={font.sm} lines={1} selectable={false}>
            {time}
          </Label>
        </View>
      )}
    </View>
  );
}

function OutputLine({ output, time }: { output: CardOutput; time: string }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space[2], minWidth: 0 }}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Label muted size={font.sm} lines={1} selectable={false}>
          {output.text}
        </Label>
      </View>
      {!!time && (
        <View style={{ flexShrink: 0 }}>
          <Label muted size={font.sm} lines={1} selectable={false}>
            {time}
          </Label>
        </View>
      )}
    </View>
  );
}

/**
 * While an automatic review runs, a strip opens under the card with the dot sweep (GUARDRAILS-SPEC §7.1.1): one line,
 * "Reviewing · 3/7 passed · running npm test". `Collapse` expands it when the review starts; when it ends the last
 * frame stays 600 ms (none under Reduce Motion) before it folds. A card mounted mid-review shows it at once.
 */
function ReviewStrip({ taskId, review, running }: { taskId: string; review: Review | undefined; running: boolean }) {
  const { colors } = useTheme();
  const reduced = useReducedMotion();
  const [held, setHeld] = useState(false);
  const was = useRef(running);
  useEffect(() => {
    const ended = was.current && !running;
    was.current = running;
    if (!ended || reduced) {
      setHeld(false);
      return;
    }
    setHeld(true);
    const timer = setTimeout(() => setHeld(false), 600);
    return () => clearTimeout(timer);
  }, [running, reduced]);
  const open = running || held;
  const progress = review ? reviewProgress(review) : null;
  const passed = progress && progress.total ? t("{passed}/{total} passed", { passed: progress.passed, total: progress.total }) : "";
  const failed = progress?.failed ? tn(progress.failed, "{n} failed", "{n} failed") : "";
  const now =
    progress?.phase === "running" && progress.current
      ? t("running {name}", { name: progress.current })
      : progress?.phase === "judging"
        ? tn(progress.judging ?? 0, "judging {n} check", "judging {n} checks")
        : progress?.phase === "starting"
          ? t("starting…")
          : "";
  const label = [
    t("Auto review running"),
    progress?.total ? t("{passed} of {total} passed", { passed: progress.passed, total: progress.total }) : "",
    failed,
    now,
  ].filter(Boolean).join(", ");
  return (
    <Collapse open={open} id={`${taskId}:review`}>
      <View
        pointerEvents="none"
        accessible
        accessibilityLabel={label}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          paddingHorizontal: space[3],
          paddingVertical: space[1.5],
          borderTopWidth: 1,
          borderTopColor: colors.border,
          borderBottomLeftRadius: radius.lg - 1,
          borderBottomRightRadius: radius.lg - 1,
          backgroundColor: tint(colors.accent, 0.06),
          overflow: "hidden",
        }}
      >
        <RunningDots color={stateColors(colors).running} seed={`${taskId}:review`} />
        <Icon name="Loader" size={13} color={colors.accent} />
        <Label size={font.sm} color={colors.accent} selectable={false}>
          {t("Reviewing")}
        </Label>
        {!!passed && <StripPart text={passed} color={colors.accent} />}
        {!!failed && <StripPart text={failed} color={colors.statusDanger} />}
        {!!now && (
          <View style={{ flexShrink: 1, minWidth: 0 }}>
            <StripPart text={now} />
          </View>
        )}
      </View>
    </Collapse>
  );
}

/** "· text" after the strip's lead word; muted unless coloured. */
function StripPart({ text, color }: { text: string; color?: string }) {
  return (
    <Label size={font.sm} color={color} muted={!color} lines={1} selectable={false}>
      {`· ${text}`}
    </Label>
  );
}

/** One footer item: an icon or a dot, then short text; coloured only when it asks the user to act (CARD-DISPLAY-SPEC §2.3). */
function Signal({ color, icon, dot = false, text }: { color?: string; icon?: string; dot?: boolean; text: string }) {
  const { colors } = useTheme();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 0 }}>
      {icon ? <Icon name={icon} size={13} color={color || colors.foregroundMuted} /> : dot ? <Dot color={color || colors.foregroundMuted} size={7} /> : null}
      <Label size={font.sm} muted={!color} color={color} lines={1} selectable={false}>
        {text}
      </Label>
    </View>
  );
}

function footerText(item: CardFooterItem, review: Review | null): string {
  switch (item.kind) {
    case "needs-you":
      return t("Needs you");
    case "errors":
      return tn(item.count, "{n} error", "{n} errors");
    case "wrapped":
      return t("Wrapped up");
    case "workspace-unavailable":
      return t("Workspace unavailable");
    case "waiting":
      return t("Waiting on {waiting}", { waiting: item.count });
    case "archived":
      return t("Archived");
    case "legacy":
      return t("Legacy");
    case "review":
      return review ? reviewLabel(review) : "";
    case "running":
      return item.of ? t("{running}/{sessions} running", { running: item.count, sessions: item.of }) : t("{n} running", { n: item.count });
    case "starting":
      return t("{n} starting", { n: item.count });
    case "subagents":
      return tn(item.count, "{n} subagent working", "{n} subagents working");
    case "unread":
      return t("{n} unread", { n: item.count });
    case "loading":
      return t("Loading…");
    case "state-unavailable":
      return t("Session state unavailable");
    case "last-known":
      return t("Last known");
    case "snoozed":
      return t("Snoozed");
  }
}

const footerIcons: Partial<Record<CardFooterItem["kind"], string>> = {
  "needs-you": "MessageCircleQuestion",
  wrapped: "CircleCheck",
  "workspace-unavailable": "TriangleAlert",
  waiting: "Hourglass",
  loading: "Loader",
  "state-unavailable": "CircleHelp",
  "last-known": "Clock",
  snoozed: "BellOff",
};

/** Session states shown with a still dot; the running edge is the card's motion (MOTION-SPEC, running state). */
const dotKinds = new Set<CardFooterItem["kind"]>(["errors", "running", "starting", "subagents", "unread"]);

/**
 * One row (CARD-DISPLAY-SPEC §2.1): what asks the user to act, then at most one thing that is happening, Last known
 * and Snoozed, and the ticket key at the end.
 */
function CardFooterRow({ footer, review, externalKey, externalFamily }: { footer: CardFooter; review: Review | null; externalKey: string; externalFamily?: ConnectorFamily }) {
  const { colors } = useTheme();
  const items = [...footer.attention, ...(footer.activity ? [footer.activity] : []), ...footer.after];
  if (!items.length && !externalKey) return null;
  const tone = (item: CardFooterItem) => (item.tone === "needsYou" ? stateColors(colors).needsYou : item.tone === "danger" ? stateColors(colors).error : undefined);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space[3], minWidth: 0 }}>
      <View style={{ flex: 1, flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space[3], rowGap: space[1], minWidth: 0 }}>
        {items.map((item) => (
          <Signal
            key={item.kind}
            color={tone(item)}
            icon={item.kind === "review" && review ? reviewIcon(review) : footerIcons[item.kind]}
            dot={dotKinds.has(item.kind)}
            text={footerText(item, review)}
          />
        ))}
      </View>
      {!!externalKey && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 3, flexShrink: 1, minWidth: 0, maxWidth: "50%" }}>
          {externalFamily ? <BrandIcon family={externalFamily} size={12} /> : <Icon name="Ticket" size={12} color={colors.foregroundMuted} />}
          <View style={{ flexShrink: 1, minWidth: 0 }}>
            <Label size={font.xs} muted lines={1} selectable={false}>{externalKey}</Label>
          </View>
        </View>
      )}
    </View>
  );
}

type CardFactsProps = {
  task: Task;
  workspace: CardWorkspace | null;
  umbrella: string;
  workpad: WorkpadSignal | null;
  ideas: number;
  sessions: number;
  display: CardDisplay;
};

function factsOf({ task, workspace, umbrella, workpad, ideas, sessions, display }: CardFactsProps) {
  return {
    place: display.workspace ? workspace : null,
    type: display.type ? task.type : undefined,
    umbrellaText: display.umbrella && umbrella ? umbrellaChipText(umbrella, task.umbrella?.role) : "",
    tags: display.tags ? task.tags || [] : [],
    checks: display.workpad && workpad ? workpadText(workpad) : "",
    ideas: display.ideas ? ideas : 0,
    sessions,
  };
}

function cardHasFacts(props: CardFactsProps) {
  const f = factsOf(props);
  return !!(f.place || f.type || f.umbrellaText || f.tags.length || f.checks || f.ideas || f.sessions);
}

/**
 * The hover row (CARD-DISPLAY-SPEC §2.2): what the card is, one muted line cut at the card's edge. The card's
 * accessible name already lists these facts.
 */
function CardFacts(props: CardFactsProps) {
  const { colors } = useTheme();
  const f = factsOf(props);
  const muted = colors.foregroundMuted;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", columnGap: space[3], minWidth: 0, overflow: "hidden" }}>
      {f.place && <Fact icon={<WorkspaceIcon workspace={f.place} size={12} />} text={workspaceLabels[f.place]} />}
      {!!f.type && <Fact icon={<TypeIcon type={f.type} size={12} />} text={taskTypeLabels[f.type]} />}
      {!!f.umbrellaText && <Fact shrink icon={<Icon name="Umbrella" size={12} color={muted} />} text={f.umbrellaText} />}
      {!!f.tags.length && (
        // Custom tags (CARD-TAGS-SPEC §6.2): the first two, then a count.
        <Fact shrink text={[...f.tags.slice(0, 2).map((x) => `#${x.tag}`), ...(f.tags.length > 2 ? [`+${f.tags.length - 2}`] : [])].join(" ")} />
      )}
      {!!f.checks && <Fact icon={<Icon name="ListChecks" size={12} color={muted} />} text={f.checks} />}
      {!!f.ideas && <Fact icon={<Icon name="Lightbulb" size={12} color={muted} />} text={`${f.ideas}`} />}
      {!!f.sessions && <Fact icon={<Icon name="MessageSquare" size={12} color={muted} />} text={`${f.sessions}`} />}
    </View>
  );
}

function Fact({ icon, text, shrink = false }: { icon?: ReactNode; text: string; shrink?: boolean }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 3, flexShrink: shrink ? 1 : 0, minWidth: 0 }}>
      {icon}
      <View style={{ flexShrink: 1, minWidth: 0 }}>
        <Label size={font.sm} muted lines={1} selectable={false}>{text}</Label>
      </View>
    </View>
  );
}
