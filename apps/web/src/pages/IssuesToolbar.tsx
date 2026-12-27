import type { Actor, Issue, IssuePriority, IssuesView } from "@agenteschat/client";
import {
  DONE_RECENT_DAYS,
  ISSUE_CARD_FIELDS,
  ISSUES_DONE,
  ISSUES_GROUPS,
  ISSUES_SORTS,
  type IssuesViewChange,
  isDefaultIssuesView,
  issueAssigneeKeys,
  issueInView,
  PRIORITY_ORDER,
} from "@agenteschat/client/lib/issues-view";
import {
  Button,
  cx,
  Dialog,
  DialogBody,
  DialogFooter,
  fold,
  Icon,
  type IconName,
  SearchField,
  Segmented,
  Switch,
} from "@agenteschat/ui";
import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActorAvatar } from "@/components/AgentAvatar";
import { actorFromKey, actorKey, NO_ACTOR, useActors } from "@/components/actors";
import { useFilterCopy } from "@/components/filters";
import { useOrg } from "@/components/org-context";
import { LayoutCards, ViewOptions } from "@/components/ViewOptions";

/** Each priority's mark: the chips', and a flag for the normal one (which has no chip). */
export const PRIORITY_ICON: Record<IssuePriority, IconName> = { high: "arrowUp", normal: "flag", low: "dash" };

const toggled = <V extends string>(list: V[], value: V) =>
  list.includes(value) ? list.filter((v) => v !== value) : [...list, value];

/**
 * "Filtro" and the filters in use: keeps the toolbar compact on one line, and opens a centered all-in-one-screen
 * dialog showing every assignee in a multi-column grid (with live counts and one-click "only" isolation), plus
 * priority and every label below without scrolling.
 */
export function IssueFilters({
  view,
  issues,
  onChange,
}: {
  view: IssuesView;
  /** The tasks loaded: who has one is who the filter dialog offers. */
  issues: Issue[];
  onChange: (change: IssuesViewChange) => void;
}) {
  const { t, i18n } = useTranslation();
  const { me } = useOrg();
  const actors = useActors();
  const copy = useFilterCopy();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const isZh = i18n.language.toLowerCase().startsWith("zh");
  const onlyText = isZh ? "仅看" : "Only";
  const onlyMeText = isZh ? "只看我" : "Only me";
  const allAssigneesText = isZh ? "全部负责人" : "All assignees";
  const doneText = isZh ? "完成" : t("common.close");
  const clearText = isZh ? "清空" : copy.clearAll;

  const mine: Actor = { type: "person", id: me.user.id };
  const myKey = actorKey(mine);

  // Precompute assignee keys once per issue list for accurate cross-dimension counts.
  const indexed = useMemo(() => issues.map((issue) => ({ issue, keys: issueAssigneeKeys(issue) })), [issues]);

  const counts = useMemo(() => {
    const now = Date.now();
    const baseView: IssuesView = { ...view, assignees: [], priorities: [], labels: [] };
    const noAssigneeView: IssuesView = { ...view, assignees: [] };
    const noPriorityView: IssuesView = { ...view, priorities: [] };
    const noLabelView: IssuesView = { ...view, labels: [] };

    const byAssignee = new Map<string, number>();
    const byPriority = new Map<IssuePriority, number>();
    const byLabel = new Map<string, number>();
    let totalInScope = 0;
    let matched = 0;

    for (const { issue, keys } of indexed) {
      if (issueInView(issue, keys, baseView, now)) totalInScope += 1;
      if (issueInView(issue, keys, view, now)) matched += 1;
      if (issueInView(issue, keys, noAssigneeView, now)) {
        for (const k of keys) byAssignee.set(k, (byAssignee.get(k) ?? 0) + 1);
      }
      if (issueInView(issue, keys, noPriorityView, now)) {
        byPriority.set(issue.priority, (byPriority.get(issue.priority) ?? 0) + 1);
      }
      if (issueInView(issue, keys, noLabelView, now)) {
        for (const l of issue.labels) byLabel.set(l, (byLabel.get(l) ?? 0) + 1);
      }
    }
    return { byAssignee, byPriority, byLabel, totalInScope, matched };
  }, [indexed, view]);

  const keys = new Set([...indexed.flatMap((x) => x.keys), ...view.assignees]);
  keys.delete(myKey);
  keys.delete(NO_ACTOR);
  // Agents and people sorted by live task count descending, then name.
  const others = [...keys]
    .map((k) => actorFromKey(k))
    .filter((a): a is Actor => a !== null)
    .sort((a, b) => {
      const diff = (counts.byAssignee.get(actorKey(b)) ?? 0) - (counts.byAssignee.get(actorKey(a)) ?? 0);
      if (diff !== 0) return diff;
      return actors.name(a).localeCompare(actors.name(b), i18n.language);
    });

  const nameOf = (key: string) => {
    const actor = actorFromKey(key);
    return actor ? actors.name(actor) : t("issues.noAssignee");
  };

  const labels = [...new Set([...issues.flatMap((i) => i.labels), ...view.labels])].sort((a, b) =>
    a.localeCompare(b, i18n.language),
  );

  const who: { key: string; label: string; actor: Actor | null }[] = [
    { key: myKey, label: t("issues.me"), actor: mine },
    ...others.map((a) => ({ key: actorKey(a), label: actors.name(a), actor: a })),
    { key: NO_ACTOR, label: t("issues.noAssignee"), actor: null },
  ];

  const foldedQuery = fold(query.trim());
  const visibleWho = foldedQuery
    ? who.filter((o) => {
        const display = o.actor ? actors.name(o.actor) : o.label;
        return fold(o.label).includes(foldedQuery) || fold(display).includes(foldedQuery);
      })
    : who;
  const visibleLabels = foldedQuery ? labels.filter((l) => fold(l).includes(foldedQuery)) : labels;

  const totalActive = view.assignees.length + view.priorities.length + view.labels.length;

  const chips: { key: string; icon: IconName; filter: string; value: string; clear: () => void }[] = [
    ...view.assignees.map((k) => ({
      key: k,
      icon: "person" as const,
      filter: t("issues.assigneeFilter"),
      value: nameOf(k),
      clear: () => onChange({ assignees: view.assignees.filter((x) => x !== k) }),
    })),
    ...view.priorities.map((p) => ({
      key: p,
      icon: "alert" as const,
      filter: t("issues.priorityFilter"),
      value: t(`issues.priority.${p}`),
      clear: () => onChange({ priorities: view.priorities.filter((x) => x !== p) }),
    })),
    ...view.labels.map((l) => ({
      key: `label:${l}`,
      icon: "pin" as const,
      filter: t("issues.labelFilter"),
      value: l,
      clear: () => onChange({ labels: view.labels.filter((x) => x !== l) }),
    })),
  ];

  const openDialog = () => {
    setQuery("");
    setOpen(true);
  };

  return (
    <>
      <span className="ac-filterbar">
        {chips.map((c) => (
          <span key={c.key} className="ac-filter ac-filter--active">
            <button type="button" className="ac-filter__trigger" onClick={openDialog}>
              <Icon name={c.icon} size={14} />
              <span className="ac-filter__text">{t("issues.filterValue", { filter: c.filter, value: c.value })}</span>
            </button>
            <button type="button" className="ac-filter__clear" aria-label={copy.clearOf(c.value)} onClick={c.clear}>
              <Icon name="close" size={14} />
            </button>
          </span>
        ))}
        <Button
          size="sm"
          icon="filter"
          iconOnly={chips.length > 0}
          aria-label={t("issues.filterButton")}
          onClick={openDialog}
        >
          {t("issues.filterButton")}
        </Button>
      </span>

      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setQuery("");
        }}
        title={t("issues.filters")}
        closeLabel={t("common.close")}
        size="lg"
        className="issues-filter-dialog"
      >
        <div className="ac-dialog__tools issues-filter-dialog__tools">
          <div className="issues-filter-dialog__search">
            <SearchField
              size="sm"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onClear={() => setQuery("")}
              clearLabel={copy.clearSearch}
              aria-label={copy.searchLabel}
              placeholder={copy.searchPlaceholder}
            />
          </div>
          <div className="issues-filter-dialog__quick">
            <Button
              size="sm"
              variant={view.assignees.length === 1 && view.assignees[0] === myKey ? "primary" : "ghost"}
              onClick={() => onChange({ assignees: [myKey] })}
            >
              {onlyMeText}
            </Button>
            {view.assignees.length > 0 && (
              <Button size="sm" variant="ghost" onClick={() => onChange({ assignees: [] })}>
                {allAssigneesText}
              </Button>
            )}
          </div>
        </div>

        <DialogBody className="issues-filter-dialog__body">
          <section className="issues-filter-section" aria-label={t("issues.assigneeFilter")}>
            <div className="issues-filter-section__head">
              <span className="issues-filter-section__title">
                {t("issues.assigneeFilter")}
                <span className="issues-filter-section__count tabular">({visibleWho.length})</span>
              </span>
              {view.assignees.length > 0 && (
                <button
                  type="button"
                  className="ac-link issues-filter-section__clear"
                  onClick={() => onChange({ assignees: [] })}
                >
                  {clearText} ({view.assignees.length})
                </button>
              )}
            </div>
            {visibleWho.length === 0 ? (
              <p className="issues-filter-empty">{t("issues.noResults")}</p>
            ) : (
              <div className="issues-filter-grid">
                {visibleWho.map((o) => {
                  const checked = view.assignees.includes(o.key);
                  const count = counts.byAssignee.get(o.key) ?? 0;
                  const muted = count === 0 && !checked && o.key !== myKey;
                  return (
                    <div key={o.key} className={cx("issues-filter-card", checked && "is-checked", muted && "is-muted")}>
                      <button
                        type="button"
                        aria-pressed={checked}
                        className="issues-filter-card__main"
                        title={o.label}
                        onClick={() => onChange({ assignees: toggled(view.assignees, o.key) })}
                      >
                        <span className={cx("issues-filter-card__box", checked && "is-checked")} aria-hidden="true">
                          {checked && <Icon name="check" size={14} />}
                        </span>
                        <span className="issues-filter-card__avatar">
                          {o.actor ? (
                            <ActorAvatar actor={o.actor} name={o.label} size="xs" />
                          ) : (
                            <Icon name="person" size={16} />
                          )}
                        </span>
                        <span className="issues-filter-card__name">{o.label}</span>
                        <span className={cx("issues-filter-card__count tabular", count === 0 && "is-zero")}>
                          {count}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="issues-filter-card__only"
                        aria-label={`${onlyText} ${o.label}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onChange({ assignees: [o.key] });
                        }}
                      >
                        {onlyText}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <div className="issues-filter-bottom">
            <section className="issues-filter-section" aria-label={t("issues.priorityFilter")}>
              <div className="issues-filter-section__head">
                <span className="issues-filter-section__title">{t("issues.priorityFilter")}</span>
                {view.priorities.length > 0 && (
                  <button
                    type="button"
                    className="ac-link issues-filter-section__clear"
                    onClick={() => onChange({ priorities: [] })}
                  >
                    {clearText}
                  </button>
                )}
              </div>
              <div className="issues-filter-pills">
                {PRIORITY_ORDER.map((p) => {
                  const checked = view.priorities.includes(p);
                  const count = counts.byPriority.get(p) ?? 0;
                  return (
                    <button
                      key={p}
                      type="button"
                      aria-pressed={checked}
                      className={cx("issues-filter-pill", checked && "is-checked")}
                      onClick={() => onChange({ priorities: toggled(view.priorities, p) })}
                    >
                      <Icon name={PRIORITY_ICON[p]} size={14} />
                      <span>{t(`issues.priority.${p}`)}</span>
                      <span className="issues-filter-pill__count tabular">{count}</span>
                    </button>
                  );
                })}
              </div>
            </section>

            {labels.length > 0 && (
              <section
                className="issues-filter-section issues-filter-section--labels"
                aria-label={t("issues.labelFilter")}
              >
                <div className="issues-filter-section__head">
                  <span className="issues-filter-section__title">
                    {t("issues.labelFilter")}
                    <span className="issues-filter-section__count tabular">({visibleLabels.length})</span>
                  </span>
                  {view.labels.length > 0 && (
                    <button
                      type="button"
                      className="ac-link issues-filter-section__clear"
                      onClick={() => onChange({ labels: [] })}
                    >
                      {clearText} ({view.labels.length})
                    </button>
                  )}
                </div>
                {visibleLabels.length === 0 ? (
                  <p className="issues-filter-empty">{t("issues.noResults")}</p>
                ) : (
                  <div className="issues-filter-pills">
                    {visibleLabels.map((l) => {
                      const checked = view.labels.includes(l);
                      const count = counts.byLabel.get(l) ?? 0;
                      return (
                        <button
                          key={l}
                          type="button"
                          aria-pressed={checked}
                          className={cx(
                            "issues-filter-pill",
                            checked && "is-checked",
                            count === 0 && !checked && "is-muted",
                          )}
                          onClick={() => onChange({ labels: toggled(view.labels, l) })}
                        >
                          <span>{l}</span>
                          <span className="issues-filter-pill__count tabular">{count}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </section>
            )}
          </div>
        </DialogBody>

        <DialogFooter
          bar
          note={
            isZh
              ? `当前命中 ${counts.matched} / ${counts.totalInScope} 个任务`
              : `${counts.matched} / ${counts.totalInScope}`
          }
        >
          {totalActive > 0 && (
            <Button size="sm" variant="ghost" onClick={() => onChange({ assignees: [], priorities: [], labels: [] })}>
              {copy.clearAll} ({totalActive})
            </Button>
          )}
          <Button size="sm" variant="primary" onClick={() => setOpen(false)}>
            {doneText}
          </Button>
        </DialogFooter>
      </Dialog>
    </>
  );
}

/**
 * "Exibição": the button reads the layout and the grouping ("Quadro · Etapa") and opens the choices: board or list,
 * group by stage, assignee or priority, the order inside each group, what the cards show, which finished tasks show,
 * canceled tasks, groups with no task. Every
 * change is kept for the person in this workspace at once, as a person expects, so nothing says it; "Voltar ao padrão"
 * when it differs from the default.
 */
export function DisplayButton({
  view,
  onChange,
}: {
  view: IssuesView;
  /** `null`: back to the default. */
  onChange: (change: IssuesViewChange | null) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const layoutName = t(view.layout === "board" ? "issues.board" : "issues.list");
  const groupName = t(`issues.display.by.${view.group}`);
  return (
    <ViewOptions
      label={t("issues.display.title")}
      buttonLabel={t("issues.display.label", { layout: layoutName, group: groupName })}
      icon={view.layout === "board" ? "grid" : "list"}
      layout={layoutName}
      detail={groupName}
    >
      <LayoutCards
        label={t("issues.display.layout")}
        value={view.layout}
        onChange={(layout) => onChange({ layout })}
        options={(["board", "list"] as const).map((l) => ({
          value: l,
          label: t(l === "board" ? "issues.board" : "issues.list"),
          picture: l,
        }))}
      />
      <div className="view-options__row view-options__row--col">
        <span className="view-options__label">{t("issues.display.group")}</span>
        <Segmented
          size="sm"
          label={t("issues.display.group")}
          value={view.group}
          onValueChange={(group) => onChange({ group })}
          options={ISSUES_GROUPS.map((g) => ({ value: g, label: t(`issues.display.by.${g}`) }))}
        />
      </div>
      <div className="view-options__row view-options__row--col">
        <span className="view-options__label">{t("issues.display.sort")}</span>
        <Segmented
          size="sm"
          label={t("issues.display.sort")}
          value={view.sort}
          onValueChange={(sort) => onChange({ sort })}
          options={ISSUES_SORTS.map((s) => ({ value: s, label: t(`issues.display.order.${s}`) }))}
        />
      </div>
      <div className="view-options__row view-options__row--col">
        <span className="view-options__label" id={`${id}-fields`}>
          {t("issues.display.fields")}
        </span>
        {/* biome-ignore lint/a11y/useSemanticElements: toggles that read their group's name, not a fieldset */}
        <div className="view-options__fields" role="group" aria-labelledby={`${id}-fields`}>
          {ISSUE_CARD_FIELDS.map((f) => (
            <Button
              key={f}
              size="sm"
              variant="ghost"
              icon={view.fields[f] ? "check" : undefined}
              aria-pressed={view.fields[f]}
              onClick={() => onChange({ fields: { ...view.fields, [f]: !view.fields[f] } })}
            >
              {t(`issues.display.field.${f}`)}
            </Button>
          ))}
        </div>
      </div>
      <div className="view-options__row view-options__row--col">
        <span className="view-options__label">{t("issues.display.done")}</span>
        <Segmented
          size="sm"
          label={t("issues.display.done")}
          value={view.done}
          onValueChange={(done) => onChange({ done })}
          options={ISSUES_DONE.map((d) => ({
            value: d,
            label: t(`issues.display.doneIs.${d}`, { days: DONE_RECENT_DAYS }),
          }))}
        />
      </div>
      <div className="view-options__row">
        <label className="view-options__label" htmlFor={`${id}-canceled`}>
          {t("issues.showCanceled")}
        </label>
        <Switch
          id={`${id}-canceled`}
          checked={view.showCanceled}
          onCheckedChange={(showCanceled) => onChange({ showCanceled })}
        />
      </div>
      <div className="view-options__row">
        <label className="view-options__label" htmlFor={`${id}-empty`}>
          {t("issues.display.hideEmpty")}
        </label>
        <Switch id={`${id}-empty`} checked={view.hideEmpty} onCheckedChange={(hideEmpty) => onChange({ hideEmpty })} />
      </div>
      {!isDefaultIssuesView(view) && (
        <div className="view-options__foot">
          <button type="button" className="ac-link view-options__reset" onClick={() => onChange(null)}>
            {t("issues.display.reset")}
          </button>
        </div>
      )}
    </ViewOptions>
  );
}
