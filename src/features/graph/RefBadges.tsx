import clsx from "clsx";
import { Cloud, Tag } from "lucide-react";
import { memo } from "react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { ContextMenu, Tooltip } from "../../design/primitives";
import { escapeHidden } from "../actions/commandText";
import type { RefTarget } from "../actions/registry";
import type { Badge } from "./badges";
import styles from "./GraphView.module.css";

/** Up to this many badges show in full; beyond it, the first two plus a "+N" chip. */
const MAX_INLINE = 3;
const SHOWN_WITH_OVERFLOW = 2;

/** Ref names as shown: hidden and bidi characters spelled out. */
export function badgeLabel(badge: Badge, t: TFunction): string {
  switch (badge.kind) {
    case "head":
      return "HEAD";
    case "local":
      return badge.upstream
        ? t("graph.withUpstream", {
            name: escapeHidden(badge.name),
            upstream: escapeHidden(badge.upstream),
          })
        : escapeHidden(badge.name);
    case "remote":
    case "tag":
      return escapeHidden(badge.name);
  }
}

/** What a label's menu acts on; detached HEAD's label leaves it to the row (its commit). */
function badgeTarget(badge: Badge): RefTarget | null {
  switch (badge.kind) {
    case "head":
      return null;
    case "local":
      return { kind: "local", name: badge.name };
    case "remote":
      return { kind: "remote", fullName: badge.name };
    case "tag":
      return { kind: "tag", name: badge.name };
  }
}

/** A label, with its ref's Actions on right-click when `menu` is given. */
function BadgeChip({ badge, menu }: { badge: Badge; menu?: (target: RefTarget) => ReactNode }) {
  const { t } = useTranslation();
  const target = badgeTarget(badge);
  // A plain element (not a component): the menu trigger attaches its handlers to it.
  const chip = chipElement(badge, t);
  return menu && target ? <ContextMenu items={menu(target)}>{chip}</ContextMenu> : chip;
}

function chipElement(badge: Badge, t: TFunction) {
  switch (badge.kind) {
    case "head":
      return <span className={clsx(styles.badge, styles.badgeHead)}>HEAD</span>;
    case "local":
      return (
        <span className={clsx(styles.badge, badge.isHead && styles.badgeHead)}>
          <span className={styles.badgeText}>{escapeHidden(badge.name)}</span>
          {badge.upstream && (
            <>
              <Cloud className={styles.badgeIcon} aria-hidden="true" strokeWidth={2} />
              <span className={styles.srOnly}>
                {t("graph.upstreamHere", { upstream: escapeHidden(badge.upstream) })}
              </span>
            </>
          )}
        </span>
      );
    case "remote":
      return (
        <span className={clsx(styles.badge, styles.badgeRemote)}>
          <span className={styles.badgeText}>{escapeHidden(badge.name)}</span>
        </span>
      );
    case "tag":
      return (
        <span className={clsx(styles.badge, styles.badgeTag)}>
          <Tag className={styles.badgeIcon} aria-hidden="true" strokeWidth={2} />
          <span className={styles.badgeText}>{escapeHidden(badge.name)}</span>
        </span>
      );
  }
}

/**
 * Ref labels of one commit: compact, with overflow collapsed into "+N" (tooltip lists all).
 * With `menu`, right-clicking a label offers that ref's Actions.
 */
export const RefBadges = memo(function RefBadges({
  badges,
  menu,
}: {
  badges: readonly Badge[];
  menu?: (target: RefTarget) => ReactNode;
}) {
  const { t } = useTranslation();
  const overflow = badges.length > MAX_INLINE;
  const shown = overflow ? badges.slice(0, SHOWN_WITH_OVERFLOW) : badges;
  const hidden = badges.length - shown.length;

  return (
    <span className={styles.badges}>
      {shown.map((b) => (
        <BadgeChip key={`${b.kind}:${"name" in b ? b.name : ""}`} badge={b} menu={menu} />
      ))}
      {overflow && (
        <Tooltip
          side="bottom"
          content={
            <span className={styles.badgeList}>
              {badges.map((b) => (
                <span key={`${b.kind}:${"name" in b ? b.name : ""}`}>{badgeLabel(b, t)}</span>
              ))}
            </span>
          }
        >
          <span className={clsx(styles.badge, styles.badgeMore)}>
            <span aria-hidden="true">+{hidden}</span>
            <span className={styles.srOnly}>
              {badges
                .slice(shown.length)
                .map((b) => badgeLabel(b, t))
                .join(", ")}
            </span>
          </span>
        </Tooltip>
      )}
    </span>
  );
});
