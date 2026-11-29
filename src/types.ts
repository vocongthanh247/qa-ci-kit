/**
 * Các kiểu dữ liệu chuẩn trung gian (Canonical Model) dùng chung cho mọi bề mặt kiểm thử
 * (API, Web UI, Mobile App) để lớp đồng bộ Plane và Bug Triage không phụ thuộc framework cụ thể nào.
 */

export type SurfaceType = 'api' | 'web' | 'mobile';

export type ReportFormat = 'junit-xml' | 'playwright-json';

export type PlanePriority = 'urgent' | 'high' | 'medium' | 'low' | 'none';

export type PlaneStateGroup = 'backlog' | 'unstarted' | 'started' | 'completed' | 'cancelled';

export type TriageStatus = 'new' | 'logged' | 'ignored' | 'resolved';

export interface SurfaceConfig {
  /** Loại bề mặt kiểm thử: api, web hoặc mobile. */
  type: SurfaceType;
  /** Tên framework sử dụng (ví dụ: framework-api, playwright-ts, mobilewright-ts, appium-java). */
  framework: string;
  /** Thư mục gốc của project/module tương đối so với file .plane-automation.json. */
  root: string;
  /** Danh sách file rule bắt buộc AI phải đọc trước khi sinh test cho surface này. */
  rules: string[];
  /** Lệnh kiểm tra nhanh (compile / lint / typecheck) trước khi chạy hoặc commit. */
  verifyCmd: string;
  /** Lệnh chạy test có hỗ trợ placeholder {tag} để lọc theo mã work item Plane. */
  runCmd: string;
  /** Định dạng báo cáo đầu ra của framework. */
  reportFormat: ReportFormat;
  /** Đường dẫn tương đối (từ surface.root) tới file hoặc thư mục chứa báo cáo test. */
  reportPath: string;
}

export interface TriageConfig {
  /** File JSON lưu lịch sử lỗi và trạng thái [x] đã check/đã log để không phải rà lại. */
  storePath: string;
  /** File HTML dashboard tĩnh xuất ra sau mỗi lần CI chạy (dùng cho GitLab Artifacts / Pages). */
  htmlOutputPath: string;
  /** URL tuỳ chọn trỏ tới Bug Triage Web (Mac Mini local hoặc GitLab Pages) để gắn vào Telegram. */
  publicUrl?: string;
}

export interface BusinessFlowConfig {
  /** Hệ thống/dịch vụ sinh dữ liệu đầu vào (ví dụ: Web Command Center API). */
  upstream: string;
  /** Hệ thống tiêu thụ hoặc nơi cần kiểm chứng UI/kết quả (ví dụ: Mobile App UI). */
  downstream: string;
  /** Đường dẫn tương đối tới file Client/Helper thật trong repo để AI đọc chữ ký hàm thực tế (chống Doc Drift). */
  seedRef: string;
  /** Vòng đời trạng thái chuẩn của thực thể trong luồng nghiệp vụ. */
  states: string[];
  /** Danh sách surface key hoặc module liên quan để lọc ngữ cảnh gọn cho AI khi có nhiều flow. */
  surfaces?: string[];
  /** Ghi chú ngắn về role/precondition nếu cần. */
  notes?: string;
}

export interface PlaneAutomationConfig {
  plane: {
    workspaceSlug: string;
    projectId?: string;
    projectIdentifier: string;
    /** Trạng thái duy nhất đánh dấu task đã sẵn sàng QA (ví dụ "Deploy QC", đổi 1 chỗ sang "Deploy STG"). */
    readyForQaState: string;
    /** Ánh xạ tên Module trên Plane sang danh sách surface key (ưu tiên chính). */
    moduleRouting: Record<string, string[]>;
    /** Ánh xạ tên Label trên Plane sang danh sách surface key (bổ trợ). */
    labelRouting: Record<string, string[]>;
    /** Surface mặc định được chọn nếu task không khớp moduleRouting lẫn labelRouting. */
    defaultSurfaces: string[];
    /** Mặc định false (Human-in-the-loop): tránh tạo bug rác tự động lên Plane. */
    autoCreateBugs: boolean;
    /** Label gắn lên Bug nếu bật chế độ tạo tự động. */
    bugLabel?: string;
    /** Tên trạng thái tự động chuyển sang khi pass (tuỳ chọn; mặc định không tự chuyển). */
    stateOnPass?: string;
    /** Tên trạng thái tự động chuyển sang khi fail (tuỳ chọn; mặc định không tự chuyển). */
    stateOnFail?: string;
  };
  triage: TriageConfig;
  /** Bản đồ luồng nghiệp vụ liên hệ thống trỏ thẳng tới file code thật (seedRef) để máy kiểm chứng được. */
  flows: Record<string, BusinessFlowConfig>;
  surfaces: Record<string, SurfaceConfig>;
}

export interface CanonicalFailure {
  /** Mã định danh ổn định của test case (class#method hoặc file::title). */
  testId: string;
  /** Tên dễ đọc của test case. */
  title: string;
  /** Thông điệp lỗi chính (đã qua bước redaction che secret). */
  message: string;
  /** Stack trace hoặc chi tiết lỗi rút gọn (đã qua bước redaction). */
  details: string;
  /** Dấu vân tay SHA-256 ổn định dùng để nhận diện bug trùng lặp giữa các lần chạy CI. */
  fingerprint: string;
  /** Khóa gom cụm nguyên nhân gốc (dùng để gộp nhiều test cùng fail do lỗi hạ tầng). */
  clusterKey?: string;
  /** Danh sách mã Plane Work Item trích xuất từ tag/title của từng test (ví dụ DAAG-1547). */
  workItemIds?: string[];
}

export interface CanonicalTestRun {
  surfaceKey: string;
  surfaceType: SurfaceType;
  framework: string;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  durationMs: number;
  failures: CanonicalFailure[];
}

export interface TriageEntry {
  fingerprint: string;
  surfaceKey: string;
  surfaceType: SurfaceType;
  framework: string;
  testId: string;
  title: string;
  message: string;
  details: string;
  /** Trạng thái duyệt của QC: new (chưa check), logged ([x] đã log Plane), ignored (flaky/env), resolved. */
  status: TriageStatus;
  /** Mã Bug trên Plane sau khi QC log thủ công (ví dụ AUTO-205). */
  planeBugId?: string;
  /** Ghi chú nhanh của QC khi duyệt lỗi. */
  note?: string;
  /** Số lần lỗi này xuất hiện liên tiếp/lặp lại qua các lần chạy CI. */
  seenCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  lastBranch?: string;
  lastCommitSha?: string;
  lastPipelineUrl?: string;
  lastWorkItemId?: string;
  /** Danh sách toàn bộ mã Work Item liên quan được trích xuất từ test tag hoặc pipeline. */
  workItemIds?: string[];
  /** Khóa gom cụm nguyên nhân gốc để hiển thị cluster trên Bug Triage Hub. */
  clusterKey?: string;
  /** Đánh dấu true khi lần chạy gần nhất của cùng surface đã pass 100% (gợi ý QC vào đóng Bug). */
  fixedCandidate?: boolean;
}

export interface TriageStore {
  version: 1;
  updatedAt: string;
  entries: Record<string, TriageEntry>;
}

export interface TriageIngestSummary {
  newFailures: TriageEntry[];
  alreadyLoggedFailures: TriageEntry[];
  ignoredFailures: TriageEntry[];
  fixedCandidates: TriageEntry[];
  storePath: string;
  htmlPath: string;
}

export interface PlaneState {
  id: string;
  name: string;
  group: string;
}

export interface PlaneCycle {
  id: string;
  name: string;
  startDate?: string;
  endDate?: string;
}

export interface PlaneModule {
  id: string;
  name: string;
  status?: string;
}

export interface PlaneWorkItem {
  id: string;
  project: string;
  sequenceId: number;
  identifier: string;
  name: string;
  descriptionHtml: string;
  descriptionStripped: string;
  stateId?: string;
  stateName?: string;
  stateGroup?: string;
  priority?: string;
  labels: string[];
  modules?: string[];
  updatedAt?: string;
}

export interface WorkItemFilter {
  state?: string;
  stateGroup?: PlaneStateGroup;
  priority?: PlanePriority;
  label?: string;
  cycle?: string;
  module?: string;
  search?: string;
  pql?: string;
  orderBy?: string;
  limit?: number;
}

export interface PlaneSyncOptions {
  pipelineUrl?: string;
  commitSha?: string;
  branch?: string;
  logMinutes?: number;
  autoCreateBugs?: boolean;
  transitionState?: boolean;
  dryRun?: boolean;
}

export interface PlaneSyncSummary {
  workItemIdentifier: string;
  commentPosted: boolean;
  linkAttached: boolean;
  stateTransitionedTo?: string;
  bugsCreated: number;
  bugsUpdated: number;
  workLogCreated: boolean;
  dryRun: boolean;
  previewComment: string;
}
