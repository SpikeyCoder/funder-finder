// What a report covers and its totals. reports-portfolio shows it and
// generate-report exports it, so the file always matches the page.

export interface ReportFilters {
  /** Only grants added since the start of this calendar period (UTC). */
  period: "all" | "year" | "quarter" | "month";
  /** Empty means every project, or every status. */
  projectIds: string[];
  statuses: string[];
}

export interface ReportGrant {
  id: string;
  project_id: string;
  amount: number | string | null;
  awarded_amount: number | string | null;
  added_at: string;
  pipeline_statuses: { name: string; slug: string; color: string; sort_order: number } | null;
  projects: { name: string } | null;
  funder_name: string;
  grant_title: string | null;
  deadline: string | null;
  source: string | null;
}

export const GRANT_COLUMNS =
  "id, project_id, amount, awarded_amount, added_at, funder_name, grant_title, deadline, source, pipeline_statuses(name, slug, color, sort_order), projects(name)";

const PERIODS = ["all", "year", "quarter", "month"];

/** Reads comma-separated filters; null when the period isn't one we know. */
export function parseFilters(get: (name: string) => unknown): ReportFilters | null {
  const list = (name: string) => String(get(name) ?? "").split(",").filter(Boolean);
  const period = String(get("period") || "all");
  if (!PERIODS.includes(period)) return null;
  return { period: period as ReportFilters["period"], projectIds: list("project_ids"), statuses: list("statuses") };
}

function periodStart(period: ReportFilters["period"], now: Date): Date {
  if (period === "all") return new Date(0);
  const month = now.getUTCMonth();
  const first = { year: 0, quarter: month - (month % 3), month }[period];
  return new Date(Date.UTC(now.getUTCFullYear(), first, 1));
}

const slugOf = (g: ReportGrant) => g.pipeline_statuses?.slug ?? "";

export function filterGrants<G extends ReportGrant>(grants: G[], f: ReportFilters, now = new Date()): G[] {
  const start = periodStart(f.period, now);
  return grants.filter((g) =>
    new Date(g.added_at) >= start &&
    (!f.projectIds.length || f.projectIds.includes(g.project_id)) &&
    (!f.statuses.length || f.statuses.includes(slugOf(g)))
  );
}

/** The projects and statuses the caller's grants use, to choose filters from. */
export function filterOptions(grants: ReportGrant[]) {
  const projects = new Map(grants.map((g) => [g.project_id, g.projects?.name ?? "Unknown"]));
  const statuses = new Map(grants.flatMap((g) => g.pipeline_statuses ? [[slugOf(g), g.pipeline_statuses]] as const : []));
  return {
    projects: [...projects].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
    statuses: [...statuses].sort(([, a], [, b]) => a.sort_order - b.sort_order).map(([slug, s]) => ({ slug, name: s.name })),
  };
}

const PENDING = ["loi_submitted", "application_submitted", "under_review"];
const SUBMITTED = ["application_submitted", "under_review", "awarded", "declined"];

/** What was asked for or, once awarded, what was given. */
export function valueOf(g: ReportGrant): number {
  return (slugOf(g) === "awarded" && Number(g.awarded_amount)) || Number(g.amount) || 0;
}

const sum = (grants: ReportGrant[]) => grants.reduce((total, g) => total + valueOf(g), 0);

export function summarise(grants: ReportGrant[]) {
  const within = (slugs: string[], of = grants) => of.filter((g) => slugs.includes(slugOf(g)));
  const awarded = within(["awarded"]);
  const decided = awarded.length + within(["declined"]).length;

  const groups = <K>(keyOf: (g: ReportGrant) => K) => {
    const map = new Map<K, ReportGrant[]>();
    for (const g of grants) map.set(keyOf(g), [...(map.get(keyOf(g)) ?? []), g]);
    return [...map.values()];
  };

  return {
    kpis: {
      total_grants: grants.length,
      proposals_submitted: within(SUBMITTED).length,
      win_rate: decided ? Math.round((awarded.length / decided) * 100) : null,
      total_awarded: sum(awarded),
      pending_ask: sum(within(PENDING)),
      avg_grant_size: awarded.length ? Math.round(sum(awarded) / awarded.length) : 0,
    },
    pipeline: groups(slugOf)
      .sort(([a], [b]) => (a.pipeline_statuses?.sort_order ?? 0) - (b.pipeline_statuses?.sort_order ?? 0))
      .map((of) => ({
        name: of[0].pipeline_statuses?.name ?? "Unknown",
        color: of[0].pipeline_statuses?.color ?? "#6b7280",
        count: of.length,
        amount: sum(of),
      })),
    byProject: groups((g) => g.project_id).map((of) => ({
      id: of[0].project_id,
      name: of[0].projects?.name ?? "Unknown",
      count: of.length,
      awarded: sum(within(["awarded"], of)),
      pending: sum(within(PENDING, of)),
    })),
    // By when each grant was added, oldest first
    timeline: groups((g) => g.added_at.slice(0, 4) + Math.ceil(Number(g.added_at.slice(5, 7)) / 3))
      .sort(([a], [b]) => a.added_at.localeCompare(b.added_at))
      .map((of) => ({
        quarter: `Q${Math.ceil(Number(of[0].added_at.slice(5, 7)) / 3)} ${of[0].added_at.slice(0, 4)}`,
        submitted: within(SUBMITTED, of).length,
        awarded: within(["awarded"], of).length,
      })),
  };
}

/** Quoted, and with a leading apostrophe where a spreadsheet would run it as a formula. */
const cell = (text: string | null | undefined) =>
  `"${(text ?? "").replace(/^(?=[=+\-@\t\r])/, "'").replace(/"/g, '""')}"`;

export function toCsv(grants: ReportGrant[]): string {
  const rows = grants.map((g) =>
    [
      cell(g.projects?.name),
      cell(g.funder_name),
      cell(g.grant_title),
      cell(g.pipeline_statuses?.name),
      valueOf(g) || "",
      g.deadline ?? "",
      cell(g.source),
      g.added_at.slice(0, 10),
    ].join(",")
  );
  return ["Project,Funder,Grant Title,Status,Amount,Deadline,Source,Added", ...rows].join("\n");
}
