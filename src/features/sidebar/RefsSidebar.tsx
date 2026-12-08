import clsx from "clsx";
import { Archive, ChevronRight, Cloud, GitBranch, Tag } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import type { Variants } from "motion/react";
import { useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { RepoTab } from "../../app/store/tabs";
import { spring, useReducedMotionSafe } from "../../design/motion";
import { Button, ContextMenu, DropdownMenu, TextField } from "../../design/primitives";
import type { BranchDivergence } from "../../ipc/bindings/BranchDivergence";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";
import { toIpcError } from "../../ipc/errors";
import { ActionMenuItems, TargetActionItems } from "../actions/ActionMenu";
import { escapeHidden, formatCount } from "../actions/commandText";
import type { RefTarget } from "../actions/registry";
import { useRemoteActions, useTargetActionsResolver } from "../actions/useRepoActions";
import { useSelectedCommit, useSelection } from "../graph/selection";
import { useDivergence, useRefs } from "../repo/useRefs";
import { parseStashMessage } from "./stash";
import { tutorialTarget, TUTORIAL_TARGETS } from "../tutorial/targets";
import type { TutorialTarget } from "../tutorial/targets";
import { useSidebar } from "./store";
import styles from "./RefsSidebar.module.css";

/**
 * A section's rows grow out of its header and fold back into it along the same path.
 * Reduced motion keeps only the cross-fade.
 */
const disclosure: Variants = {
  closed: { height: 0, opacity: 0, transition: spring.snappy },
  open: { height: "auto", opacity: 1, transition: spring.snappy },
};

const NAV_ITEM = "[data-nav-item]";
const SKELETON_WIDTHS = ["62%", "48%", "71%", "40%", "56%"];

interface RefItem {
  key: string;
  label: string;
  secondary?: string;
  /** The commit the row selects. */
  target: string;
  /** What its menus act on. */
  ref: RefTarget;
  isHead?: boolean;
  /** A local branch's upstream. */
  upstream?: string;
}

interface RemoteItems {
  remote: string;
  items: RefItem[];
}

interface Sections {
  local: RefItem[];
  remotes: RemoteItems[];
  tags: RefItem[];
  stashes: RefItem[];
}

function buildSections(refs: RefsSnapshot, filter: string): Sections {
  const query = filter.trim().toLocaleLowerCase();
  const matches = (...texts: (string | null | undefined)[]) =>
    query === "" || texts.some((text) => text?.toLocaleLowerCase().includes(query));

  const local = refs.local
    .filter((b) => matches(b.name))
    .map((b): RefItem => ({
      key: `local:${b.name}`,
      label: b.name,
      target: b.target,
      ref: { kind: "local", name: b.name },
      isHead: b.isHead,
      upstream: b.upstream ?? undefined,
    }));

  const remotes = refs.remotes
    .map((group) => ({
      remote: group.remote,
      // `<remote>/HEAD` points at another remote branch; it isn't one itself.
      items: group.branches
        .filter((b) => b.name !== "HEAD" && matches(b.fullName))
        .map((b): RefItem => ({
          key: `remote:${b.fullName}`,
          label: b.name,
          target: b.target,
          ref: { kind: "remote", fullName: b.fullName },
        })),
    }))
    .filter((group) => query === "" || group.items.length > 0);

  const tags = refs.tags
    .filter((tag) => matches(tag.name))
    .map((tag): RefItem => ({
      key: `tag:${tag.name}`,
      label: tag.name,
      target: tag.target,
      ref: { kind: "tag", name: tag.name },
    }));

  const stashes = refs.stashes.flatMap((stash): RefItem[] => {
    const { branch, message } = parseStashMessage(stash.message);
    if (!matches(message, branch)) return [];
    return [
      {
        key: `stash:${stash.index}`,
        label: message,
        secondary: branch ?? undefined,
        target: stash.target,
        ref: { kind: "stash", index: stash.index, id: stash.target },
      },
    ];
  });

  return { local, remotes, tags, stashes };
}

interface SectionProps {
  id: string;
  title: string;
  count: number;
  icon?: LucideIcon;
  nested?: boolean;
  /** While filtering, matches show even in collapsed sections (their state is kept). */
  forceOpen: boolean;
  /** The header's Actions: its context menu and a More menu shown on hover or focus. */
  menu?: { label: string; items: ReactNode };
  /** Where a Tutorial Mission's "Show me" can point. */
  target?: TutorialTarget;
  children: ReactNode;
}

function Section({
  id,
  title,
  count,
  icon: Icon,
  nested,
  forceOpen,
  menu,
  target,
  children,
}: SectionProps) {
  const collapsed = useSidebar((s) => s.collapsed[id] === true) && !forceOpen;
  const toggle = useSidebar((s) => s.toggle);
  const variants = useReducedMotionSafe(disclosure);
  const titleId = useId();

  const headerButton = (
    <button
      type="button"
      className={nested ? styles.groupHeader : styles.header}
      aria-expanded={!collapsed}
      data-nav-item=""
      data-disclosure=""
      onClick={() => toggle(id)}
    >
      <ChevronRight aria-hidden="true" size={12} strokeWidth={2.25} className={styles.chevron} />
      {Icon && <Icon aria-hidden="true" size={14} strokeWidth={1.75} className={styles.rowIcon} />}
      <span id={titleId} className={styles.headerTitle}>
        {title}
      </span>
      <span className={styles.count}>{count}</span>
    </button>
  );

  return (
    <div
      role="group"
      aria-labelledby={titleId}
      className={clsx(styles.section, nested && styles.nested)}
      {...(target ? tutorialTarget(target) : {})}
    >
      {menu ? (
        <div className={styles.headerRow} data-menu-row="">
          <ContextMenu items={menu.items}>{headerButton}</ContextMenu>
          <DropdownMenu label={menu.label} revealOnHover className={styles.more}>
            {menu.items}
          </DropdownMenu>
        </div>
      ) : (
        headerButton
      )}
      <AnimatePresence initial={false}>
        {!collapsed && (
          <motion.div
            key="rows"
            className={styles.body}
            variants={variants}
            initial="closed"
            animate="open"
            exit="closed"
          >
            <ul className={styles.list}>{children}</ul>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/**
 * `↑2 ↓1`: how far a local branch is ahead of and behind its upstream. Each side shows
 * only when it isn't 0; nothing shows when both are 0 or not known. Read out as
 * "2 commits ahead, 1 behind origin/main".
 */
function AheadBehind({ tracking }: { tracking: BranchDivergence & { upstream: string } }) {
  const { t, i18n } = useTranslation();
  const countText = (n: number) => formatCount(n, i18n.language);
  const ahead = tracking.ahead ?? 0;
  const behind = tracking.behind ?? 0;
  if (ahead === 0 && behind === 0) return null;
  const which = ahead > 0 && behind > 0 ? "both" : ahead > 0 ? "ahead" : "behind";
  const label = t(`sidebar.aheadBehind.${which}`, {
    count: ahead > 0 ? ahead : behind,
    ahead: countText(ahead),
    behind: countText(behind),
    upstream: escapeHidden(tracking.upstream),
  });
  return (
    <>
      <span className={clsx(styles.trailing, styles.aheadBehind)} aria-hidden="true">
        {ahead > 0 && <span>↑{countText(ahead)}</span>}
        {behind > 0 && <span>↓{countText(behind)}</span>}
      </span>
      <span className={styles.srOnly}>, {label}</span>
    </>
  );
}

interface RefRowProps {
  tab: RepoTab;
  item: RefItem;
  icon: LucideIcon;
  current: boolean;
  /** Its ahead/behind counts, once known. */
  divergence?: BranchDivergence;
  onSelect(item: RefItem): void;
  /** A local branch's double-click or Enter. */
  onCheckout(item: RefItem): void;
}

/**
 * One ref: click selects its commit; a local branch checks out on double-click or Enter.
 * Its Actions are in the context menu and the More menu that appears on hover or focus.
 */
function RefRow({ tab, item, icon: Icon, current, divergence, onSelect, onCheckout }: RefRowProps) {
  const { t } = useTranslation();
  const local = item.ref.kind === "local";
  // Counts for another upstream (refs and divergence read at different moments) don't count.
  const tracking =
    item.upstream !== undefined && divergence?.upstream === item.upstream
      ? { ...divergence, upstream: item.upstream }
      : undefined;
  const items = <TargetActionItems tab={tab} target={item.ref} />;
  return (
    <li className={styles.item} data-menu-row="">
      <ContextMenu items={items}>
        <button
          type="button"
          className={styles.row}
          data-nav-item=""
          aria-current={current ? "true" : undefined}
          onClick={() => onSelect(item)}
          onDoubleClick={local ? () => onCheckout(item) : undefined}
          onKeyDown={(e) => {
            if (!local || e.key !== "Enter" || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) {
              return;
            }
            e.preventDefault();
            onCheckout(item);
          }}
        >
          <Icon aria-hidden="true" size={14} strokeWidth={1.75} className={styles.rowIcon} />
          <span className={clsx(styles.name, item.isHead && styles.headName)}>
            {escapeHidden(item.label)}
          </span>
          {item.isHead && (
            <>
              <span className={styles.headDot} aria-hidden="true" />
              <span className={styles.srOnly}>, {t("sidebar.currentBranch")}</span>
            </>
          )}
          {tracking && <AheadBehind tracking={tracking} />}
          {item.secondary && (
            <span className={styles.secondary}>{escapeHidden(item.secondary)}</span>
          )}
        </button>
      </ContextMenu>
      <DropdownMenu
        label={t("sidebar.moreActions", { name: escapeHidden(item.label) })}
        revealOnHover
        className={styles.more}
      >
        {items}
      </DropdownMenu>
    </li>
  );
}

/** Add Remote…, for the Remotes section's menus. */
function AddRemoteItems({ tab }: { tab: RepoTab }) {
  return <ActionMenuItems actions={[useRemoteActions(tab).addRemote]} />;
}

/** One remote's Actions (Remove Remote), for its group header's menus. */
function RemoteItems({ tab, remote }: { tab: RepoTab; remote: string }) {
  return <ActionMenuItems actions={useRemoteActions(tab).forRemote(remote)} />;
}

function NoneRow() {
  const { t } = useTranslation();
  return <li className={styles.none}>{t("sidebar.none")}</li>;
}

/** Arrow keys move between rows and headers; Left/Right fold and unfold a header. */
function onNavKeyDown(e: KeyboardEvent<HTMLElement>) {
  if (e.altKey || e.ctrlKey || e.metaKey) return;
  const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(NAV_ITEM));
  const active = document.activeElement;
  const index = items.findIndex((el) => el === active);
  if (index === -1) return;
  const current = items[index];
  let next: HTMLElement | undefined;
  switch (e.key) {
    case "ArrowDown":
      next = items[index + 1];
      break;
    case "ArrowUp":
      next = items[index - 1];
      break;
    case "Home":
      next = items[0];
      break;
    case "End":
      next = items[items.length - 1];
      break;
    case "ArrowLeft":
    case "ArrowRight": {
      if (!current) return;
      const expanded = current.getAttribute("aria-expanded");
      const wantOpen = e.key === "ArrowRight";
      if (expanded !== null) {
        if ((expanded === "true") !== wantOpen) current.click();
        e.preventDefault();
        return;
      }
      // A row: Left jumps to its section header.
      if (!wantOpen) {
        next =
          current
            .closest('[role="group"]')
            ?.querySelector<HTMLElement>(
              ":scope > [data-disclosure], :scope > [data-menu-row] > [data-disclosure]",
            ) ?? undefined;
      }
      break;
    }
    default:
      return;
  }
  e.preventDefault();
  next?.focus();
}

export interface RefsSidebarProps {
  tab: RepoTab;
}

/**
 * Source list of the tab's refs: Local, Remotes (per remote), Tags and Stashes, each
 * collapsible (remembered globally) and filtered by one field (per tab, not persisted).
 * Choosing a ref selects its commit; the graph reveals it.
 */
export function RefsSidebar({ tab }: RefsSidebarProps) {
  const { t } = useTranslation();
  const refs = useRefs(tab.repoId);
  const divergence = useDivergence(tab.repoId).data;
  const filter = useSidebar((s) => s.filterByTab[tab.id] ?? "");
  const setFilter = useSidebar((s) => s.setFilter);
  const select = useSelection((s) => s.select);
  const selectedId = useSelectedCommit(tab.id);
  const actionsFor = useTargetActionsResolver(tab);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const navRef = useRef<HTMLElement>(null);

  const filtering = filter.trim() !== "";
  const sections = useMemo(
    () => (refs.data ? buildSections(refs.data, filter) : null),
    [refs.data, filter],
  );

  function onSelect(item: RefItem) {
    setActiveKey(item.key);
    select(tab.id, item.target);
  }

  /** Runs the branch's Check Out Action (it does nothing when that is disabled). */
  function onCheckout(item: RefItem) {
    actionsFor(item.ref)
      .find((a) => a.id === "checkout")
      ?.perform();
  }

  function onFilterKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Escape" && filter !== "") {
      e.preventDefault();
      e.stopPropagation();
      setFilter(tab.id, "");
    } else if (e.key === "ArrowDown") {
      const first = navRef.current?.querySelector<HTMLElement>(NAV_ITEM);
      if (first) {
        e.preventDefault();
        first.focus();
      }
    }
  }

  const rows = (items: RefItem[], icon: LucideIcon) =>
    items.length === 0 ? (
      <NoneRow />
    ) : (
      items.map((item) => (
        <RefRow
          key={item.key}
          tab={tab}
          item={item}
          icon={icon}
          current={item.key === activeKey && item.target === selectedId}
          divergence={item.ref.kind === "local" ? divergence?.get(item.ref.name) : undefined}
          onSelect={onSelect}
          onCheckout={onCheckout}
        />
      ))
    );

  let body: ReactNode;
  if (refs.error) {
    body = (
      <div className={styles.state} role="alert">
        <p>{t("sidebar.loadFailed", { message: toIpcError(refs.error).message })}</p>
        <Button size="sm" onClick={() => void refs.refetch()}>
          {t("common.retry")}
        </Button>
      </div>
    );
  } else if (!sections) {
    body = (
      <div className={styles.loading}>
        <span role="status" className={styles.srOnly}>
          {t("sidebar.loading")}
        </span>
        {SKELETON_WIDTHS.map((width, i) => (
          <span key={i} className={styles.skeleton} style={{ width }} aria-hidden="true" />
        ))}
      </div>
    );
  } else {
    const remoteCount = sections.remotes.reduce((n, group) => n + group.items.length, 0);
    const show = (count: number) => !filtering || count > 0;
    const anything =
      sections.local.length + remoteCount + sections.tags.length + sections.stashes.length > 0;
    body = (
      <>
        {show(sections.local.length) && (
          <Section
            id="local"
            target={TUTORIAL_TARGETS.localBranches}
            title={t("sidebar.local")}
            count={sections.local.length}
            forceOpen={filtering}
          >
            {rows(sections.local, GitBranch)}
          </Section>
        )}
        {show(remoteCount) && (
          <Section
            id="remotes"
            title={t("sidebar.remotes")}
            count={remoteCount}
            forceOpen={filtering}
            menu={{ label: t("sidebar.remotesActions"), items: <AddRemoteItems tab={tab} /> }}
          >
            {sections.remotes.length === 0 ? (
              <NoneRow />
            ) : (
              sections.remotes.map((group) => (
                <li key={group.remote}>
                  <Section
                    id={`remote:${group.remote}`}
                    title={group.remote}
                    count={group.items.length}
                    icon={Cloud}
                    nested
                    forceOpen={filtering}
                    menu={{
                      label: t("sidebar.moreActions", { name: escapeHidden(group.remote) }),
                      items: <RemoteItems tab={tab} remote={group.remote} />,
                    }}
                  >
                    {rows(group.items, GitBranch)}
                  </Section>
                </li>
              ))
            )}
          </Section>
        )}
        {show(sections.tags.length) && (
          <Section
            id="tags"
            title={t("sidebar.tags")}
            count={sections.tags.length}
            forceOpen={filtering}
          >
            {rows(sections.tags, Tag)}
          </Section>
        )}
        {show(sections.stashes.length) && (
          <Section
            id="stashes"
            title={t("sidebar.stashes")}
            count={sections.stashes.length}
            forceOpen={filtering}
          >
            {rows(sections.stashes, Archive)}
          </Section>
        )}
        {filtering && !anything && (
          <p className={styles.noMatches}>{t("sidebar.noMatches", { filter: filter.trim() })}</p>
        )}
      </>
    );
  }

  return (
    <div className={styles.sidebar}>
      <div className={styles.filter}>
        <TextField
          type="search"
          label={t("sidebar.filter")}
          hideLabel
          placeholder={t("sidebar.filterPlaceholder")}
          value={filter}
          onChange={(text) => setFilter(tab.id, text)}
          onKeyDown={onFilterKeyDown}
        />
      </div>
      {/* The nav only delegates arrow-key navigation to the focusable rows inside it. */}
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
      <nav
        ref={navRef}
        aria-label={t("sidebar.label")}
        className={styles.nav}
        onKeyDown={onNavKeyDown}
      >
        {body}
      </nav>
    </div>
  );
}
