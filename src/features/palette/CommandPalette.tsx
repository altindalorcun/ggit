import * as RadixDialog from "@radix-ui/react-dialog";
import { Archive, Check, Cloud, GitBranch, Search, Tag } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import type { Variants } from "motion/react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { useTabs } from "../../app/store/tabs";
import type { RepoTab } from "../../app/store/tabs";
import { spring, useReducedMotionSafe } from "../../design/motion";
import { Button, Kbd } from "../../design/primitives";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";
import { toIpcError } from "../../ipc/errors";
import { escapeHidden } from "../actions/commandText";
import type { ActionId, RefTarget, RepoAction } from "../actions/registry";
import {
  headLabel,
  useAppActions,
  useRepoActions,
  useTargetActions,
  useTargetActionsResolver,
} from "../actions/useRepoActions";
import { useRefs } from "../repo/useRefs";
import { rank } from "./match";
import { usePalette } from "./store";
import type { PaletteStep, PickStep, RefStep } from "./store";
import { usePaletteShortcut } from "./usePaletteShortcut";
import styles from "./CommandPalette.module.css";

/**
 * Grows down from the top centre, where it sits, and settles without overshoot; leaves
 * along the same path, a little quicker. Reduced motion keeps only the fade.
 */
const panelVariants: Variants = {
  hidden: { opacity: 0, scale: 0.96 },
  visible: { opacity: 1, scale: 1, transition: spring.default },
  exit: { opacity: 0, scale: 0.96, transition: spring.snappy },
};

const scrimVariants: Variants = {
  hidden: { opacity: 0 },
  visible: { opacity: 1, transition: { duration: 0.2, ease: "easeOut" } },
  exit: { opacity: 0, transition: { duration: 0.15, ease: "easeOut" } },
};

/** Actions that open a picker step instead of running: the palette stays open for them. */
const PICKERS: ReadonlySet<ActionId> = new Set<ActionId>([
  "newBranchFrom",
  "checkoutBranch",
  "branchActions",
  "tagActions",
  "stashActions",
  "mergeInto",
]);

/** The Action a picked ref runs, per step (from `useTargetActions`, guards and all). */
const STEP_ACTION: Record<RefStep, ActionId> = {
  checkout: "checkout",
  merge: "merge",
  createBranch: "newBranchHere",
};

/** One palette row. */
interface PaletteItem {
  key: string;
  title: string;
  /** Under the title: why the row can't run. */
  description?: string;
  /** The git command, muted monospace; empty for none. */
  command: string;
  shortcut?: string;
  disabled: boolean;
  /** A setting the row turns on or off: whether it is on (a check mark, `aria-checked`). */
  checked?: boolean;
  icon?: LucideIcon;
  /** What the row is, for assistive tech (sighted users read the icon). */
  kind?: string;
  run(): void;
}

interface PaletteBodyProps {
  query: string;
  onQueryChange(query: string): void;
  /** Already matched, ranked and capped. */
  items: PaletteItem[];
  placeholder: string;
  listLabel: string;
  /** Shown when there are no rows. */
  empty: string;
  /** The notice when the highlighted row vanished (its title is passed in, escaped). */
  gone(title: string): string;
  /** Reading the rows failed: shown instead of `empty`, with a retry. */
  error?: { message: string; retryLabel: string; onRetry(): void };
  /** The picker's name, shown in the search field. */
  chip?: string;
  /** Backspace on an empty query goes back; absent when there is nowhere to go. */
  onBack?: () => void;
}

/**
 * The search field (a combobox) and the listbox under it. Focus stays in the field; ↑/↓
 * move the active row (`aria-activedescendant`), Enter runs it. A disabled row is listed,
 * says why, and does nothing.
 *
 * The row the user moved to is remembered by its key, not its position, because the rows
 * can change under it (refs refresh while the palette is open). If it vanishes, the
 * highlight goes back to the first runnable row, a notice says what happened, and Enter
 * runs nothing until the user picks again: Enter never lands on a neighbour.
 */
function PaletteBody({
  query,
  onQueryChange,
  items,
  placeholder,
  listLabel,
  empty,
  gone,
  error,
  chip,
  onBack,
}: PaletteBodyProps) {
  const listId = useId();
  const chipId = useId();
  // The row the user moved to, for the query it was chosen under; otherwise the first
  // runnable row is active, so Enter does the obvious thing as the results change. A step
  // returned to with Back starts on the row it had (if it is still listed).
  const [cursor, setCursor] = useState<{ query: string; key: string; title: string } | null>(() => {
    const key = usePalette.getState().restore;
    const item = key === null ? undefined : items.find((i) => i.key === key);
    return item ? { query, key: item.key, title: item.title } : null;
  });
  const chosen = cursor !== null && cursor.query === query ? cursor : null;
  const chosenIndex = chosen === null ? -1 : items.findIndex((item) => item.key === chosen.key);
  /** The row the user chose, gone from the list. */
  const lost = chosen !== null && chosenIndex < 0 ? chosen : null;
  const firstRunnable = Math.max(
    0,
    items.findIndex((item) => !item.disabled),
  );
  const active = items.length === 0 ? -1 : chosenIndex >= 0 ? chosenIndex : firstRunnable;

  function choose(index: number) {
    const item = items[index];
    if (item) setCursor({ query, key: item.key, title: item.title });
  }
  const optionId = (index: number) => `${listId}-option-${index}`;
  const activeId = active >= 0 ? optionId(active) : undefined;

  useEffect(() => {
    if (activeId === undefined) return;
    document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
  }, [activeId]);

  function run(index: number) {
    const item = items[index];
    if (!item || item.disabled) return;
    // A step it moves on to can come back here, to this row.
    usePalette.getState().noteHighlight(item.key);
    item.run();
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing) return;
    switch (e.key) {
      case "ArrowDown":
      case "ArrowUp": {
        e.preventDefault();
        if (items.length === 0) return;
        const next = active + (e.key === "ArrowDown" ? 1 : -1);
        choose(Math.max(0, Math.min(items.length - 1, next)));
        return;
      }
      case "Enter":
        e.preventDefault();
        // The chosen row vanished: the highlight moved on its own, so don't act on it.
        if (lost === null) run(active);
        return;
      case "Backspace":
        if (query === "" && onBack) {
          e.preventDefault();
          onBack();
        }
        return;
    }
  }

  return (
    <>
      <div className={styles.field}>
        <Search aria-hidden="true" size={16} strokeWidth={2} className={styles.searchIcon} />
        {chip && (
          <span id={chipId} className={styles.chip}>
            {chip}
          </span>
        )}
        <input
          className={styles.input}
          role="combobox"
          aria-expanded={items.length > 0}
          aria-controls={listId}
          aria-activedescendant={activeId}
          aria-autocomplete="list"
          aria-label={placeholder}
          aria-describedby={chip ? chipId : undefined}
          placeholder={placeholder}
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={onKeyDown}
          // A new step gets a fresh field; it takes focus as it mounts.
          // eslint-disable-next-line jsx-a11y/no-autofocus -- the palette is a modal that must take focus
          autoFocus
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          autoComplete="off"
        />
      </div>
      {lost && (
        <p role="status" className={styles.notice}>
          {gone(lost.title)}
        </p>
      )}
      <div role="listbox" id={listId} aria-label={listLabel} className={styles.list}>
        {items.map((item, index) => {
          const Icon = item.icon;
          return (
            // Options stay unfocusable on purpose: focus remains in the search field
            // (aria-activedescendant) and the keyboard path is the field's onKeyDown.
            // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/interactive-supports-focus
            <div
              key={item.key}
              id={optionId(index)}
              role="option"
              aria-selected={index === active}
              aria-disabled={item.disabled || undefined}
              aria-checked={item.checked}
              className={styles.option}
              data-active={index === active || undefined}
              // Hover follows the pointer, not the list scrolling under a still pointer.
              onPointerMove={() => {
                if (index !== active || lost !== null) choose(index);
              }}
              // Keep focus (and the caret) in the search field.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => run(index)}
            >
              {Icon && (
                <Icon aria-hidden="true" size={14} strokeWidth={2} className={styles.icon} />
              )}
              <span className={styles.text}>
                <span className={styles.title} data-title="">
                  {item.title}
                </span>
                {item.kind && <span className={styles.srOnly}>{item.kind}</span>}
                {item.description && <span className={styles.description}>{item.description}</span>}
              </span>
              {item.command && <code className={styles.command}>{item.command}</code>}
              {item.shortcut && <Kbd keys={item.shortcut.split("+")} className={styles.kbd} />}
              {item.checked !== undefined && (
                <Check
                  aria-hidden="true"
                  size={14}
                  strokeWidth={2}
                  className={styles.check}
                  data-on={item.checked || undefined}
                />
              )}
            </div>
          );
        })}
      </div>
      {items.length === 0 &&
        (error ? (
          <div role="alert" className={styles.empty}>
            <p className={styles.errorText}>{error.message}</p>
            <Button size="sm" onClick={error.onRetry}>
              {error.retryLabel}
            </Button>
          </div>
        ) : (
          <p role="status" className={styles.empty}>
            {empty}
          </p>
        ))}
    </>
  );
}

/** Step 1: the Actions, matched by title. */
function ActionStep({ actions }: { actions: readonly RepoAction[] }) {
  const { t } = useTranslation();
  const close = usePalette((s) => s.close);
  const [query, setQuery] = useState("");

  const items = rank(
    actions.filter((a) => a.id !== "commandPalette"),
    query,
    (a) => a.title,
  ).map((a): PaletteItem => ({
    key: a.id,
    title: a.title,
    description: a.disabledReason,
    command: a.command,
    shortcut: a.shortcut,
    disabled: a.disabled,
    checked: a.checked,
    // A picker moves the palette to its step; anything else closes it, then runs.
    run: PICKERS.has(a.id)
      ? () => a.perform()
      : () => {
          close();
          a.perform();
        },
  }));

  return (
    <PaletteBody
      query={query}
      onQueryChange={setQuery}
      items={items}
      placeholder={t("palette.placeholder")}
      listLabel={t("palette.list")}
      empty={t("palette.noResults")}
      gone={(name) => t("palette.goneAction", { name })}
    />
  );
}

/** A ref a picker can list. */
interface RefCandidate {
  target: RefTarget;
  /** As git names it: `main`, `origin/main`, `v1.0`, `stash@{0}: On main: wip`. */
  name: string;
  kind: "local" | "remote" | "tag" | "stash";
}

const KIND_ICONS: Record<RefCandidate["kind"], LucideIcon> = {
  local: GitBranch,
  remote: Cloud,
  tag: Tag,
  stash: Archive,
};

/** The refs a step lists: branches (local, then remote), plus tags to branch from. */
function refCandidates(refs: RefsSnapshot, step: RefStep): RefCandidate[] {
  const out: RefCandidate[] = refs.local.map((b) => ({
    target: { kind: "local", name: b.name },
    name: b.name,
    kind: "local",
  }));
  for (const group of refs.remotes) {
    for (const b of group.branches) {
      out.push({
        target: { kind: "remote", fullName: b.fullName },
        name: b.fullName,
        kind: "remote",
      });
    }
  }
  if (step === "createBranch") {
    for (const tag of refs.tags) {
      out.push({ target: { kind: "tag", name: tag.name }, name: tag.name, kind: "tag" });
    }
  }
  return out;
}

/** The refs Branch…, Tag… and Stash… list. */
function pickCandidates(refs: RefsSnapshot, step: PickStep): RefCandidate[] {
  switch (step) {
    case "branch":
      return refCandidates(refs, "checkout");
    case "tag":
      return refs.tags.map((tag) => ({
        target: { kind: "tag", name: tag.name },
        name: tag.name,
        kind: "tag",
      }));
    case "stash":
      return refs.stashes.map((stash) => ({
        target: { kind: "stash", index: stash.index, id: stash.target },
        name: `stash@{${stash.index}}: ${stash.message}`,
        kind: "stash",
      }));
  }
}

/** The ref picked for the `target` step, as the current refs list it; `null` once gone. */
function findCandidate(refs: RefsSnapshot, target: RefTarget): RefCandidate | null {
  const step: PickStep =
    target.kind === "tag" ? "tag" : target.kind === "stash" ? "stash" : "branch";
  const same = (t: RefTarget) => JSON.stringify(t) === JSON.stringify(target);
  return pickCandidates(refs, step).find((c) => same(c.target)) ?? null;
}

/** The parts of a picker step every picker shares: rows' looks, the empty and error text. */
function usePickerFrame(tab: RepoTab) {
  const { t } = useTranslation();
  const refsQuery = useRefs(tab.repoId);
  const refs = refsQuery.data;
  const row = (c: RefCandidate) => ({
    key: `${c.kind}:${c.name}`,
    title: escapeHidden(c.name),
    icon: KIND_ICONS[c.kind],
    kind: t(`palette.kind.${c.kind}`),
  });
  // Only when there is nothing to show: a failed refresh keeps the last refs listed.
  const error =
    refs === undefined && refsQuery.isError
      ? {
          message: t("palette.loadFailed", {
            reason: t(`gitAction.errors.${toIpcError(refsQuery.error).kind}`),
          }),
          retryLabel: t("common.retry"),
          onRetry: () => void refsQuery.refetch(),
        }
      : undefined;
  return { refs, row, error };
}

/**
 * Branch…, Tag… and Stash…: pick a ref (by the same matcher as every picker), then the
 * `target` step lists what can be done with it.
 */
function TargetPicker({ step, tab }: { step: PickStep; tab: RepoTab }) {
  const { t } = useTranslation();
  const pick = usePalette((s) => s.pick);
  const back = usePalette((s) => s.back);
  const canGoBack = usePalette((s) => s.canGoBack);
  const { refs, row, error } = usePickerFrame(tab);
  const [query, setQuery] = useState("");

  const candidates = useMemo(() => (refs ? pickCandidates(refs, step) : []), [refs, step]);
  const items = rank(candidates, query, (c) => c.name).map((c): PaletteItem => ({
    ...row(c),
    command: "",
    disabled: false,
    run: () => pick(c.target),
  }));
  let empty: string;
  if (refs === undefined) empty = t("palette.loading");
  else if (candidates.length === 0) empty = t(`palette.steps.${step}.none`);
  else empty = t(`palette.steps.${step}.noResults`);

  return (
    <PaletteBody
      query={query}
      onQueryChange={setQuery}
      items={items}
      chip={t(`palette.steps.${step}.label`)}
      placeholder={t(`palette.steps.${step}.placeholder`)}
      listLabel={t(`palette.steps.${step}.list`)}
      empty={empty}
      gone={(name) => t("palette.gone", { name })}
      error={error}
      onBack={canGoBack ? back : undefined}
    />
  );
}

/**
 * The Actions of the ref just picked (`useTargetActions`, as its context menu lists them):
 * title, git command, and why one can't run. Enter runs it through the usual guards,
 * Command Preview and dialogs. A ref that vanishes meanwhile lists nothing.
 */
function TargetActions({ target, tab }: { target: RefTarget; tab: RepoTab }) {
  const { t } = useTranslation();
  const close = usePalette((s) => s.close);
  const back = usePalette((s) => s.back);
  const { refs } = usePickerFrame(tab);
  const actions = useTargetActions(tab, target);
  const [query, setQuery] = useState("");
  // Named as it was picked, also once it is gone.
  const [picked] = useState(() => (refs ? findCandidate(refs, target) : null));
  const present = refs !== undefined && findCandidate(refs, target) !== null;
  const name = escapeHidden(picked?.name ?? "");

  const items = present
    ? rank(actions, query, (a) => a.title).map((a): PaletteItem => ({
        key: a.id,
        title: a.title,
        description: a.disabledReason,
        command: a.command,
        shortcut: a.shortcut,
        disabled: a.disabled,
        run: () => {
          close();
          a.perform();
        },
      }))
    : [];
  let empty: string;
  if (refs === undefined) empty = t("palette.loading");
  else if (!present) empty = t("palette.gone", { name });
  else empty = t("palette.steps.target.noResults");

  return (
    <PaletteBody
      query={query}
      onQueryChange={setQuery}
      items={items}
      chip={name}
      placeholder={t("palette.steps.target.placeholder", { name })}
      listLabel={t("palette.steps.target.list", { name })}
      empty={empty}
      gone={(title) => t("palette.goneAction", { name: title })}
      onBack={back}
    />
  );
}

/**
 * Step 2: a ref picker. Picking a ref runs its Action from `useTargetActions` (check out,
 * merge into the current branch, or the new-branch dialog), so its guards, Command Preview
 * and dialogs are the ones the sidebar uses. Only the visible rows are resolved.
 */
function RefPicker({ step, tab }: { step: RefStep; tab: RepoTab }) {
  const { t } = useTranslation();
  const close = usePalette((s) => s.close);
  const back = usePalette((s) => s.back);
  const canGoBack = usePalette((s) => s.canGoBack);
  const refsQuery = useRefs(tab.repoId);
  const refs = refsQuery.data;
  const resolve = useTargetActionsResolver(tab);
  const [query, setQuery] = useState("");

  const candidates = useMemo(() => (refs ? refCandidates(refs, step) : []), [refs, step]);
  const items = rank(candidates, query, (c) => c.name).map((c): PaletteItem => {
    const title = escapeHidden(c.name);
    const row = {
      key: `${c.kind}:${c.name}`,
      title,
      icon: KIND_ICONS[c.kind],
      kind: t(`palette.kind.${c.kind}`),
    };
    const action = resolve(c.target).find((a) => a.id === STEP_ACTION[step]);
    // Every listed kind has the step's Action today; if one ever doesn't, say so.
    if (action === undefined) {
      return {
        ...row,
        description: t("palette.unavailable", { name: title }),
        command: "",
        disabled: true,
        run: () => {},
      };
    }
    return {
      ...row,
      description: action.disabledReason,
      command: action.command,
      disabled: action.disabled,
      run: () => {
        close();
        action.perform();
      },
    };
  });
  // Only when there is nothing to show: a failed refresh keeps the last refs listed.
  const failed = refs === undefined && refsQuery.isError;
  let empty: string;
  if (refs === undefined) empty = t("palette.loading");
  else if (candidates.length === 0) empty = t(`palette.steps.${step}.none`);
  else empty = t(`palette.steps.${step}.noResults`);

  return (
    <PaletteBody
      query={query}
      onQueryChange={setQuery}
      items={items}
      chip={t(`palette.steps.${step}.label`, { current: escapeHidden(headLabel(refs)) })}
      placeholder={t(`palette.steps.${step}.placeholder`)}
      listLabel={t(`palette.steps.${step}.list`)}
      empty={empty}
      gone={(name) => t("palette.gone", { name })}
      error={
        failed
          ? {
              message: t("palette.loadFailed", {
                reason: t(`gitAction.errors.${toIpcError(refsQuery.error).kind}`),
              }),
              retryLabel: t("common.retry"),
              onRetry: () => void refsQuery.refetch(),
            }
          : undefined
      }
      onBack={canGoBack ? back : undefined}
    />
  );
}

interface CommandPaletteProps {
  actions: readonly RepoAction[];
  /** The active Repository Tab; `null` on the Welcome Screen (no pickers then). */
  tab: RepoTab | null;
}

/**
 * The command palette (⌘K): a search field over the Actions, and pickers for refs. Esc
 * goes back a step or closes; closing gives focus back to whatever had it, unless what
 * the palette ran (a dialog) took it.
 */
export function CommandPalette({ actions, tab }: CommandPaletteProps) {
  const { t } = useTranslation();
  const step = usePalette((s) => s.step);
  const target = usePalette((s) => s.target);
  const back = usePalette((s) => s.back);
  const close = usePalette((s) => s.close);
  const panel = useReducedMotionSafe(panelVariants);
  const scrim = useReducedMotionSafe(scrimVariants);
  const contentRef = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const open = step !== null;
  const shown: PaletteStep | null = tab === null && step !== null ? "actions" : step;

  // Before the palette's field takes focus (it mounts a render later, in the portal).
  useLayoutEffect(() => {
    if (!open) return;
    const focused = document.activeElement;
    returnFocus.current =
      focused instanceof HTMLElement && focused !== document.body ? focused : null;
  }, [open]);

  // Once closed, and once the palette's focus trap has let go (a passive effect too), but
  // before a dialog the palette opened mounts and takes focus (and remembers this one).
  useEffect(() => {
    if (open) return;
    const target = returnFocus.current;
    returnFocus.current = null;
    const focused = document.activeElement;
    const inPalette =
      focused === null ||
      focused === document.body ||
      (contentRef.current?.contains(focused) ?? false);
    if (target?.isConnected && inPalette) target.focus();
  }, [open]);

  return (
    <RadixDialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <AnimatePresence>
        {shown !== null && (
          <RadixDialog.Portal forceMount>
            <RadixDialog.Overlay asChild forceMount>
              <motion.div
                className={styles.scrim}
                variants={scrim}
                initial="hidden"
                animate="visible"
                exit="exit"
              />
            </RadixDialog.Overlay>
            <div className={styles.positioner}>
              <RadixDialog.Content
                asChild
                forceMount
                ref={contentRef}
                aria-describedby={undefined}
                onEscapeKeyDown={(e) => {
                  e.preventDefault();
                  // Esc first cancels an IME composition, never the palette.
                  if (!e.isComposing) back();
                }}
                // Focus is given back on close (see above), immediately, not after the exit.
                onCloseAutoFocus={(e) => e.preventDefault()}
              >
                <motion.div
                  className={styles.panel}
                  variants={panel}
                  initial="hidden"
                  animate="visible"
                  exit="exit"
                >
                  <RadixDialog.Title className={styles.srOnly}>
                    {t("actions.commandPalette.title")}
                  </RadixDialog.Title>
                  {shown === "actions" || tab === null ? (
                    <ActionStep key="actions" actions={actions} />
                  ) : shown === "target" ? (
                    target && (
                      <TargetActions key={JSON.stringify(target)} target={target} tab={tab} />
                    )
                  ) : shown === "branch" || shown === "tag" || shown === "stash" ? (
                    <TargetPicker key={shown} step={shown} tab={tab} />
                  ) : (
                    <RefPicker key={shown} step={shown} tab={tab} />
                  )}
                </motion.div>
              </RadixDialog.Content>
            </div>
          </RadixDialog.Portal>
        )}
      </AnimatePresence>
    </RadixDialog.Root>
  );
}

function RepoPalette({ tab }: { tab: RepoTab }) {
  const actions = useRepoActions(tab);
  usePaletteShortcut(actions);
  return <CommandPalette actions={actions} tab={tab} />;
}

function AppPalette() {
  const actions = useAppActions();
  usePaletteShortcut(actions);
  return <CommandPalette actions={actions} tab={null} />;
}

/**
 * The palette and the window's keyboard shortcuts, for the active Repository Tab (or the
 * app alone on the Welcome Screen). Mount once.
 */
export function PaletteHost() {
  const activeTab = useTabs((s) => s.tabs.find((tab) => tab.id === s.activeId) ?? null);
  return activeTab ? <RepoPalette tab={activeTab} /> : <AppPalette />;
}
