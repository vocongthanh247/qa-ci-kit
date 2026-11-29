import type {
  PlaneCycle,
  PlaneModule,
  PlaneState,
  PlaneWorkItem,
  WorkItemFilter,
} from './types.js';

export interface PlaneClientOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
}

interface RawPlaneProject {
  id: string;
  identifier?: string;
  name?: string;
}

interface RawPlaneWorkItem {
  id: string;
  project: string;
  sequence_id: number;
  name: string;
  description_html?: string;
  description_stripped?: string;
  state?: string | { id?: string; name?: string; group?: string };
  priority?: string;
  labels?: Array<string | { id?: string; name?: string }>;
  updated_at?: string;
}

interface RawPlaneLabel {
  id: string;
  name: string;
}

interface RawPlaneState {
  id: string;
  name: string;
  group?: string;
}

interface RawPlaneCycle {
  id: string;
  name: string;
  start_date?: string;
  end_date?: string;
}

interface RawPlaneModule {
  id: string;
  name: string;
  status?: string;
}

const PRIORITY_RANK: Record<string, number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
  none: 4,
};

/**
 * Client gọi Plane REST API v1 phục vụ đồng bộ 2 chiều đầy đủ:
 * lọc Work Item theo state/priority/label/cycle/module/search/PQL, quản lý trạng thái,
 * gắn external link pipeline, đăng comment, chống tạo trùng Bug bằng fingerprint và ghi work log.
 */
export class PlaneClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;

  constructor(options: PlaneClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  private async request<T>(method: string, apiPath: string, body?: unknown): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(`${this.baseUrl}${apiPath}`, {
        method,
        headers: {
          'X-API-Key': this.apiKey,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      if (!response.ok) {
        const errorBody = (await response.text()).slice(0, 300);
        throw new Error(`Plane API ${method} ${apiPath} failed with HTTP ${response.status}: ${errorBody}`);
      }
      if (response.status === 204) {
        return undefined as T;
      }
      return (await response.json()) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  private unwrapResults<T>(payload: T[] | { results?: T[] }): T[] {
    if (Array.isArray(payload)) {
      return payload;
    }
    return payload.results ?? [];
  }

  private mapWorkItem(
    raw: RawPlaneWorkItem,
    projectIdentifier: string,
    labelMap: Map<string, string>,
    stateMap: Map<string, PlaneState>,
  ): PlaneWorkItem {
    const resolvedLabels = (raw.labels ?? [])
      .map((entry) => (typeof entry === 'string' ? (labelMap.get(entry) ?? entry) : (entry.name ?? '')))
      .filter((name) => name.length > 0);

    const stateId = typeof raw.state === 'string' ? raw.state : raw.state?.id;
    const mappedState = stateId ? stateMap.get(stateId) : undefined;
    const stateName =
      (typeof raw.state === 'object' ? raw.state?.name : undefined) ?? mappedState?.name;
    const stateGroup =
      (typeof raw.state === 'object' ? raw.state?.group : undefined) ?? mappedState?.group;

    return {
      id: raw.id,
      project: raw.project,
      sequenceId: raw.sequence_id,
      identifier: `${projectIdentifier.toUpperCase()}-${raw.sequence_id}`,
      name: raw.name,
      descriptionHtml: raw.description_html ?? '',
      descriptionStripped: raw.description_stripped ?? '',
      stateId,
      stateName,
      stateGroup,
      priority: raw.priority ?? 'none',
      labels: resolvedLabels,
      updatedAt: raw.updated_at,
    };
  }

  async resolveProjectId(workspaceSlug: string, projectIdentifier: string): Promise<string> {
    const payload = await this.request<RawPlaneProject[] | { results?: RawPlaneProject[] }>(
      'GET',
      `/api/v1/workspaces/${encodeURIComponent(workspaceSlug)}/projects/`,
    );
    const projects = this.unwrapResults(payload);
    const matched = projects.find(
      (project) => project.identifier?.toUpperCase() === projectIdentifier.toUpperCase(),
    );
    if (!matched) {
      throw new Error(
        `Plane project with identifier "${projectIdentifier}" was not found in workspace "${workspaceSlug}".`,
      );
    }
    return matched.id;
  }

  async listLabels(workspaceSlug: string, projectId: string): Promise<RawPlaneLabel[]> {
    const payload = await this.request<RawPlaneLabel[] | { results?: RawPlaneLabel[] }>(
      'GET',
      `/api/v1/workspaces/${encodeURIComponent(workspaceSlug)}/projects/${encodeURIComponent(projectId)}/labels/`,
    );
    return this.unwrapResults(payload);
  }

  async listStates(workspaceSlug: string, projectId: string): Promise<PlaneState[]> {
    const payload = await this.request<RawPlaneState[] | { results?: RawPlaneState[] }>(
      'GET',
      `/api/v1/workspaces/${encodeURIComponent(workspaceSlug)}/projects/${encodeURIComponent(projectId)}/states/`,
    );
    return this.unwrapResults(payload).map((s) => ({
      id: s.id,
      name: s.name,
      group: s.group ?? 'unstarted',
    }));
  }

  async listCycles(workspaceSlug: string, projectId: string, status?: string): Promise<PlaneCycle[]> {
    const query = status ? `?status=${encodeURIComponent(status)}` : '';
    const payload = await this.request<RawPlaneCycle[] | { results?: RawPlaneCycle[] }>(
      'GET',
      `/api/v1/workspaces/${encodeURIComponent(workspaceSlug)}/projects/${encodeURIComponent(projectId)}/cycles/${query}`,
    );
    return this.unwrapResults(payload).map((c) => ({
      id: c.id,
      name: c.name,
      startDate: c.start_date,
      endDate: c.end_date,
    }));
  }

  async listModules(workspaceSlug: string, projectId: string): Promise<PlaneModule[]> {
    const payload = await this.request<RawPlaneModule[] | { results?: RawPlaneModule[] }>(
      'GET',
      `/api/v1/workspaces/${encodeURIComponent(workspaceSlug)}/projects/${encodeURIComponent(projectId)}/modules/`,
    );
    return this.unwrapResults(payload).map((m) => ({
      id: m.id,
      name: m.name,
      status: m.status,
    }));
  }

  /**
   * Liệt kê và lọc Work Item theo chuẩn Plane MCP (hỗ trợ state, stateGroup, priority, label,
   * cycle, module, search, PQL, orderBy và limit; tự quy đổi tên dễ đọc sang UUID).
   */
  async listWorkItems(
    workspaceSlug: string,
    projectId: string,
    projectIdentifier: string,
    filter: WorkItemFilter = {},
  ): Promise<PlaneWorkItem[]> {
    const [labels, states] = await Promise.all([
      this.listLabels(workspaceSlug, projectId).catch(() => [] as RawPlaneLabel[]),
      this.listStates(workspaceSlug, projectId).catch(() => [] as PlaneState[]),
    ]);
    const labelMap = new Map(labels.map((item) => [item.id, item.name]));
    const stateMap = new Map(states.map((item) => [item.id, item]));

    let apiPath = `/api/v1/workspaces/${encodeURIComponent(workspaceSlug)}/projects/${encodeURIComponent(projectId)}/work-items/`;

    if (filter.cycle) {
      const cycles = await this.listCycles(workspaceSlug, projectId);
      const matched = cycles.find(
        (c) => c.id === filter.cycle || c.name.toLowerCase() === filter.cycle?.toLowerCase(),
      );
      if (!matched) {
        throw new Error(`Plane cycle "${filter.cycle}" not found in project "${projectIdentifier}".`);
      }
      apiPath = `/api/v1/workspaces/${encodeURIComponent(workspaceSlug)}/projects/${encodeURIComponent(projectId)}/cycles/${encodeURIComponent(matched.id)}/cycle-issues/`;
    } else if (filter.module) {
      const modules = await this.listModules(workspaceSlug, projectId);
      const matched = modules.find(
        (m) => m.id === filter.module || m.name.toLowerCase() === filter.module?.toLowerCase(),
      );
      if (!matched) {
        throw new Error(`Plane module "${filter.module}" not found in project "${projectIdentifier}".`);
      }
      apiPath = `/api/v1/workspaces/${encodeURIComponent(workspaceSlug)}/projects/${encodeURIComponent(projectId)}/modules/${encodeURIComponent(matched.id)}/module-issues/`;
    }

    const params = new URLSearchParams();
    if (filter.pql) params.set('pql', filter.pql);
    if (filter.orderBy) params.set('order_by', filter.orderBy);
    const querySuffix = params.toString() ? `?${params.toString()}` : '';

    const payload = await this.request<RawPlaneWorkItem[] | { results?: RawPlaneWorkItem[] }>(
      'GET',
      `${apiPath}${querySuffix}`,
    );

    let items = this.unwrapResults(payload).map((raw) =>
      this.mapWorkItem(raw, projectIdentifier, labelMap, stateMap),
    );

    if (filter.state) {
      const target = filter.state.trim().toLowerCase();
      items = items.filter(
        (item) =>
          item.stateId?.toLowerCase() === target || item.stateName?.toLowerCase() === target,
      );
    }
    if (filter.stateGroup) {
      const targetGroup = filter.stateGroup.toLowerCase();
      items = items.filter((item) => item.stateGroup?.toLowerCase() === targetGroup);
    }
    if (filter.priority) {
      const targetPriority = filter.priority.toLowerCase();
      items = items.filter((item) => (item.priority ?? 'none').toLowerCase() === targetPriority);
    }
    if (filter.label) {
      const targetLabel = filter.label.trim().toLowerCase();
      items = items.filter((item) =>
        item.labels.some((lbl) => lbl.toLowerCase() === targetLabel),
      );
    }
    if (filter.search) {
      const needle = filter.search.trim().toLowerCase();
      items = items.filter(
        (item) =>
          item.name.toLowerCase().includes(needle) ||
          item.descriptionStripped.toLowerCase().includes(needle) ||
          item.identifier.toLowerCase().includes(needle),
      );
    }

    if (filter.orderBy === 'priority') {
      items.sort(
        (a, b) =>
          (PRIORITY_RANK[a.priority ?? 'none'] ?? 9) - (PRIORITY_RANK[b.priority ?? 'none'] ?? 9),
      );
    } else if (filter.orderBy === 'sequence_id') {
      items.sort((a, b) => a.sequenceId - b.sequenceId);
    } else if (filter.orderBy === '-sequence_id') {
      items.sort((a, b) => b.sequenceId - a.sequenceId);
    }

    if (filter.limit && filter.limit > 0) {
      items = items.slice(0, filter.limit);
    }

    return items;
  }

  async listWorkItemModules(
    workspaceSlug: string,
    projectId: string,
    workItemId: string,
  ): Promise<string[]> {
    const modules = await this.listModules(workspaceSlug, projectId).catch(() => [] as PlaneModule[]);
    const matchedNames: string[] = [];
    await Promise.all(
      modules.map(async (mod) => {
        try {
          const payload = await this.request<RawPlaneWorkItem[] | { results?: RawPlaneWorkItem[] }>(
            'GET',
            `/api/v1/workspaces/${encodeURIComponent(workspaceSlug)}/projects/${encodeURIComponent(projectId)}/modules/${encodeURIComponent(mod.id)}/module-issues/`,
          );
          const issues = this.unwrapResults(payload);
          if (issues.some((issue) => issue.id === workItemId)) {
            matchedNames.push(mod.name);
          }
        } catch {
          // Bỏ qua module không truy vấn được để không làm fail toàn bộ quá trình lấy ngữ cảnh
        }
      }),
    );
    return matchedNames.sort();
  }

  async listWorkItemComments(
    workspaceSlug: string,
    projectId: string,
    workItemId: string,
  ): Promise<Array<{ id: string; commentStripped: string; createdAt?: string }>> {
    const payload = await this.request<
      Array<{ id: string; comment_stripped?: string; comment_html?: string; created_at?: string }> |
      { results?: Array<{ id: string; comment_stripped?: string; comment_html?: string; created_at?: string }> }
    >(
      'GET',
      `/api/v1/workspaces/${encodeURIComponent(workspaceSlug)}/projects/${encodeURIComponent(projectId)}/work-items/${encodeURIComponent(workItemId)}/comments/`,
    );
    return this.unwrapResults(payload)
      .slice(-10)
      .map((c) => ({
        id: c.id,
        commentStripped: (c.comment_stripped ?? c.comment_html ?? '').trim(),
        createdAt: c.created_at,
      }));
  }

  async listWorkItemLinks(
    workspaceSlug: string,
    projectId: string,
    workItemId: string,
  ): Promise<Array<{ id: string; title: string; url: string }>> {
    const payload = await this.request<
      Array<{ id: string; title?: string; url: string }> |
      { results?: Array<{ id: string; title?: string; url: string }> }
    >(
      'GET',
      `/api/v1/workspaces/${encodeURIComponent(workspaceSlug)}/projects/${encodeURIComponent(projectId)}/work-items/${encodeURIComponent(workItemId)}/links/`,
    );
    return this.unwrapResults(payload).map((l) => ({
      id: l.id,
      title: l.title ?? l.url,
      url: l.url,
    }));
  }

  async listSubWorkItems(
    workspaceSlug: string,
    projectId: string,
    projectIdentifier: string,
    parentWorkItemId: string,
  ): Promise<Array<{ identifier: string; name: string; stateName?: string; priority?: string }>> {
    const payload = await this.request<
      Array<RawPlaneWorkItem & { parent?: string | null }> |
      { results?: Array<RawPlaneWorkItem & { parent?: string | null }> }
    >(
      'GET',
      `/api/v1/workspaces/${encodeURIComponent(workspaceSlug)}/projects/${encodeURIComponent(projectId)}/work-items/?parent=${encodeURIComponent(parentWorkItemId)}`,
    );
    const states = await this.listStates(workspaceSlug, projectId).catch(() => [] as PlaneState[]);
    const stateMap = new Map(states.map((s) => [s.id, s]));
    return this.unwrapResults(payload)
      .filter((item) => item.parent === parentWorkItemId)
      .map((item) => {
        const stateId = typeof item.state === 'string' ? item.state : item.state?.id;
        return {
          identifier: `${projectIdentifier.toUpperCase()}-${item.sequence_id}`,
          name: item.name,
          stateName:
            (typeof item.state === 'object' ? item.state?.name : undefined) ??
            (stateId ? stateMap.get(stateId)?.name : undefined),
          priority: item.priority ?? 'none',
        };
      });
  }

  async getWorkItemByIdentifier(
    workspaceSlug: string,
    projectId: string,
    identifier: string,
  ): Promise<PlaneWorkItem> {
    const normalized = identifier.trim().toUpperCase();
    const seqMatch = /^([A-Z0-9_-]+)-(\d+)$/.exec(normalized);
    if (!seqMatch) {
      throw new Error(`Invalid Plane work item identifier "${identifier}". Expected format like AUTO-123.`);
    }
    const projectPrefix = seqMatch[1]!;
    const targetSequence = Number(seqMatch[2]);

    const [labels, states] = await Promise.all([
      this.listLabels(workspaceSlug, projectId).catch(() => [] as RawPlaneLabel[]),
      this.listStates(workspaceSlug, projectId).catch(() => [] as PlaneState[]),
    ]);
    const labelMap = new Map(labels.map((item) => [item.id, item.name]));
    const stateMap = new Map(states.map((item) => [item.id, item]));

    // Ưu tiên gọi thẳng endpoint retrieve_by_identifier để không bị giới hạn phân trang 100 bản ghi
    let found: PlaneWorkItem | undefined;
    try {
      const direct = await this.request<RawPlaneWorkItem>(
        'GET',
        `/api/v1/workspaces/${encodeURIComponent(workspaceSlug)}/work-items/${encodeURIComponent(normalized)}/?expand=state,labels`,
      );
      if (direct && direct.id) {
        found = this.mapWorkItem(direct, projectPrefix, labelMap, stateMap);
      }
    } catch {
      // Fallback sang danh sách nếu bản Plane tự host cũ không bật endpoint retrieve_by_identifier
    }

    if (!found) {
      const items = await this.listWorkItems(workspaceSlug, projectId, projectPrefix);
      found = items.find((item) => item.sequenceId === targetSequence);
    }
    if (!found) {
      throw new Error(`Plane work item "${normalized}" not found in project "${projectId}".`);
    }
    found.modules = await this.listWorkItemModules(workspaceSlug, projectId, found.id);
    return found;
  }

  async updateWorkItem(
    workspaceSlug: string,
    projectId: string,
    workItemId: string,
    patch: { state?: string; priority?: string; labels?: string[] },
  ): Promise<void> {
    await this.request(
      'PATCH',
      `/api/v1/workspaces/${encodeURIComponent(workspaceSlug)}/projects/${encodeURIComponent(projectId)}/work-items/${encodeURIComponent(workItemId)}/`,
      patch,
    );
  }

  async addWorkItemComment(
    workspaceSlug: string,
    projectId: string,
    workItemId: string,
    commentHtml: string,
  ): Promise<void> {
    await this.request(
      'POST',
      `/api/v1/workspaces/${encodeURIComponent(workspaceSlug)}/projects/${encodeURIComponent(projectId)}/work-items/${encodeURIComponent(workItemId)}/comments/`,
      { comment_html: commentHtml },
    );
  }

  async addWorkItemLink(
    workspaceSlug: string,
    projectId: string,
    workItemId: string,
    title: string,
    url: string,
  ): Promise<void> {
    await this.request(
      'POST',
      `/api/v1/workspaces/${encodeURIComponent(workspaceSlug)}/projects/${encodeURIComponent(projectId)}/work-items/${encodeURIComponent(workItemId)}/links/`,
      { title, url },
    );
  }

  async findWorkItemByFingerprint(
    workspaceSlug: string,
    projectId: string,
    fingerprint: string,
  ): Promise<RawPlaneWorkItem | null> {
    const marker = `qa-fingerprint:${fingerprint}`;
    const payload = await this.request<RawPlaneWorkItem[] | { results?: RawPlaneWorkItem[] }>(
      'GET',
      `/api/v1/workspaces/${encodeURIComponent(workspaceSlug)}/projects/${encodeURIComponent(projectId)}/work-items/`,
    );
    const items = this.unwrapResults(payload);
    return (
      items.find(
        (item) =>
          (item.description_html ?? '').includes(marker) ||
          (item.description_stripped ?? '').includes(marker),
      ) ?? null
    );
  }

  async createBugWorkItem(
    workspaceSlug: string,
    projectId: string,
    params: {
      name: string;
      descriptionHtml: string;
      priority?: 'urgent' | 'high' | 'medium' | 'low';
      labelIds?: string[];
    },
  ): Promise<RawPlaneWorkItem> {
    return this.request<RawPlaneWorkItem>(
      'POST',
      `/api/v1/workspaces/${encodeURIComponent(workspaceSlug)}/projects/${encodeURIComponent(projectId)}/work-items/`,
      {
        name: params.name,
        description_html: params.descriptionHtml,
        priority: params.priority ?? 'high',
        ...(params.labelIds && params.labelIds.length > 0 ? { labels: params.labelIds } : {}),
      },
    );
  }

  async createWorkLog(
    workspaceSlug: string,
    projectId: string,
    workItemId: string,
    durationMinutes: number,
    description: string,
  ): Promise<void> {
    await this.request(
      'POST',
      `/api/v1/workspaces/${encodeURIComponent(workspaceSlug)}/projects/${encodeURIComponent(projectId)}/work-items/${encodeURIComponent(workItemId)}/worklogs/`,
      {
        duration: durationMinutes,
        description,
      },
    );
  }
}
