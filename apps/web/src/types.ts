export type DataQuality = 'verified' | 'estimate' | 'assumption';
export type Role = 'owner' | 'admin' | 'operator' | 'viewer';

export interface Me {
  user: { id: string; email: string; displayName: string };
  workspaces: { id: string; name: string; slug: string; role: Role }[];
}

export interface Run {
  id: string; workflowKey: string; status: 'queued' | 'running' | 'succeeded' | 'failed'; idempotencyKey: string;
  triggeredBy: string;
  result: { found?: number; date?: string; scored?: number; reminded?: number; notifications?: number; campaigns?: number; rows?: number; alertsCreated?: number; skipped?: { productId: string; reason: string }[]; errors?: { productId?: string; taskId?: string; reason: string }[] } | null;
  error: string | null; attempts: number; startedAt: string; finishedAt: string | null;
}

export interface Integration { provider: string; mode: 'mock' | 'live' | 'disabled'; status: string; details: { note?: string } }

export interface Overview {
  products: {
    total: number; byStatus: Record<string, number>;
    topScored: { id: string; sku: string; name: string; total: number; band: string; confidence: number }[];
  };
  automation: { recentRuns: Run[] };
  integrations: Integration[];
  alerts: { severity: 'error' | 'warning' | 'info'; message: string; productId: string; href?: string }[];
  crm: CrmSummary;
  marketing: MarketingSummary;
  operations: OperationsSummary;
  plannedModules: { key: string; name: string; phase: number }[];
}

export interface ProductRow {
  id: string; sku: string; name: string; category: string | null; sellingPriceAed: number; status: string;
  quoteCount: number; evidenceCount: number; archivedAt: string | null;
  competitionLevel: number | null; competitionQuality: DataQuality;
  economics: ProductEconomicsSummary | null; latestEvidenceAt: string | null; hasVerifiedQuote: boolean; supplierStatus: 'none' | 'unverified' | 'verified';
  latestScore: { total: number; band: string; confidence: number; computedAt: string } | null;
}

export interface Quote {
  id: string; supplierId: string; supplierName: string; unitPrice: number; currency: string; fxToAed: number; moq: number;
  leadTimeDays: number | null; intlShippingPerUnitAed: number; dutyRate: number; clearanceHandlingPerUnitAed: number;
  quality: DataQuality; quotedAt: string; notes: string | null;
}
export interface Evidence { id: string; kind: string; label: string; strength: number; quality: DataQuality; source: string | null }

export interface ScoreFactor { key: string; label: string; weight: number; points: number; explanation: string; quality: DataQuality }
export interface ProductScore { total: number; confidence: number; band: string; factors: ScoreFactor[]; caveats: string[] }

export interface CostBreakdown {
  productCostAed: number; intlShippingAed: number; dutyAed: number; clearanceHandlingAed: number; landedCostAed: number;
  netRevenueAed: number; vatAed: number; paymentFeesAed: number; packagingAed: number; lastMileDeliveryAed: number;
  grossProfitAed: number; grossMarginPct: number; returnLossAed: number; expectedProfitAed: number; breakEvenCpaAed: number;
  estimatedCpaAed: number | null; netProfitPerOrderAed: number | null; breakEvenRoas: number | null;
}

export interface Assumptions {
  packagingAed: number; lastMileDeliveryAed: number; returnShippingAed: number; vatRate: number; paymentFeeRate: number;
  paymentFeeFixedAed: number; returnRate: number; adCostPerClickAed: number; conversionRate: number;
}

export interface Economics {
  productId: string; sku: string; name: string; sellingPriceAed: number; quote: Quote;
  costs: CostBreakdown; score: ProductScore; assumptions: Assumptions;
}

export interface ProductDetail {
  product: { id: string; sku: string; name: string; category: string | null; description: string | null; sellingPriceAed: number; status: string; competitionLevel: number | null; competitionQuality: DataQuality; archivedAt: string | null };
  quotes: Quote[]; evidence: Evidence[];
  scoreHistory: { total: number; confidence: number; band: string; computedBy: string; computedAt: string }[];
}

export interface Supplier { id: string; name: string; country: string; contact: string | null; notes: string | null; reliabilityNote: string | null; quoteCount: number; archivedAt: string | null }

export interface Settings {
  workspace: { id: string; name: string; slug: string; currency: string; timezone: string };
  yourRole: Role;
  members: { id: string; email: string; displayName: string; role: Role }[];
  integrations: Integration[];
}

export interface ImportResult {
  dryRun: boolean; totalRows: number; validRows: number; imported: number;
  errors: { row: number; field: string | null; message: string }[];
}

export type Stage = 'new' | 'contacted' | 'qualified' | 'proposal' | 'won' | 'lost';
export type Consent = 'unknown' | 'requested' | 'granted' | 'withdrawn';

export interface CrmSummary {
  byStage: Partial<Record<Stage, number>>; total: number; followUpsOverdue: number; followUpsNext24h: number;
  openConversations: number; needsHuman: number; unreadNotifications: number;
}

export interface Lead {
  id: string; name: string; phone: string | null; phoneNormalized: string | null; email: string | null; source: string; sourceDetail: string | null;
  consentStatus: Consent; consentNote: string | null; consentUpdatedAt: string | null; stage: Stage; lostReason: string | null; stageChangedAt: string;
  assignedTo: string | null; assignedName: string | null; productInterestId: string | null; productInterestName: string | null;
  createdAt: string; updatedAt: string; openTasks: number; nextDueAt: string | null; conversationCount: number;
}

export interface Task {
  id: string; leadId: string; leadName: string; title: string; kind: 'task' | 'follow_up'; dueAt: string | null; status: 'open' | 'done' | 'cancelled';
  assignedTo: string | null; assignedName: string | null; completedAt: string | null; reminderSentAt: string | null; overdue: boolean;
}

export interface LeadDetailResponse {
  lead: Lead;
  notes: { id: string; body: string; createdAt: string; author: string | null }[];
  tasks: Task[];
  conversations: { id: string; channel: string; status: string; handler: string; lastMessageAt: string }[];
}

export interface Member { id: string; displayName: string; role: Role }
export interface HistoryEvent { id: number; action: string; actor: string; metadata: Record<string, unknown>; createdAt: string }
export interface Notification { id: string; kind: string; title: string; body: string | null; leadId: string | null; entityType: string | null; entityId: string | null; createdAt: string; readAt: string | null }

export interface Conversation {
  id: string; leadId: string | null; leadName: string | null; leadConsent: Consent | null; channel: string; provider: string; customerName: string;
  customerHandle: string; status: 'open' | 'needs_human' | 'closed'; handler: 'assistant' | 'human'; handoffReason: string | null; handoffAt: string | null;
  assignedTo: string | null; assignedName: string | null; lastMessageAt: string; lastInboundAt: string | null;
  lastMessagePreview: string | null; lastDirection: string | null; hasPendingDraft: boolean; demoMode: boolean;
}
export interface Message {
  id: string; direction: 'inbound' | 'outbound'; senderType: string; senderName: string | null; body: string;
  delivery: 'received' | 'simulated' | 'sent' | 'failed'; draftId: string | null; createdAt: string;
}
export interface GroundingFact { type: string; productId: string | null; sku: string | null; value: string | number; source: string }
export interface Draft {
  id: string; conversationId: string; body: string; originalBody: string; provider: string; intent: string; grounding: GroundingFact[];
  flags: string[]; requiresHuman: boolean; status: string; edited: boolean; createdAt: string;
}
export interface ConversationDetail {
  conversation: Conversation; messages: Message[]; pendingDraft: Draft | null;
  sendGuard: { allowed: boolean; code?: string; message?: string };
}

// ---- marketing (Phase 4) ----------------------------------------------------------------------------------------------

export type CampaignStatus = 'draft' | 'pending_approval' | 'approved' | 'active' | 'paused' | 'completed';
export type Objective = 'sales' | 'leads' | 'traffic' | 'awareness';

export interface MarketingSummary { byStatus: Partial<Record<CampaignStatus, number>>; simulatedSpendAed: number; liveCapAed: number; source: 'simulated' }

export interface Campaign {
  id: string; name: string; description: string | null; objective: Objective; productId: string; productName: string | null; productSku: string | null;
  status: CampaignStatus; version: number; dailyBudgetAed: number; totalBudgetCapAed: number; startDate: string; endDate: string; provider: string; externalId: string | null;
  demoMode: boolean; planner: { provider?: string; assumptions?: string[]; missingInformation?: string[] } | null; createdByName: string | null;
  createdAt: string; updatedAt: string; activatedAt: string | null; completedAt: string | null;
  simulatedSpendAed?: number; capUsedPct?: number;
}

export interface ClaimIssue { code: string; severity: 'block' | 'warn'; match: string; message: string }
export interface Risk { severity: 'high' | 'medium' | 'info'; code: string; message: string }
export interface EconomicsView { breakEvenCpaAed: number; estimatedCpaAed: number | null; grossMarginPct: number; expectedProfitAed: number; confidence: number }

export interface Creative {
  id: string; adSetId: string | null; name: string; headline: string; primaryText: string; callToAction: string; brief: string | null; status: 'active' | 'archived';
  claimIssues: ClaimIssue[]; claimsOk: boolean;
}
export interface AdSet { id: string; name: string; audienceId: string | null; audienceName: string | null; dailyBudgetAed: number }
export interface Approval {
  id: string; campaignVersion: number; decision: 'pending' | 'approved' | 'rejected' | 'invalidated' | 'consumed'; requestedBy: string | null; requestedAt: string;
  requestedDailyAed: number; requestedCapAed: number; decidedBy: string | null; decidedAt: string | null; note: string | null; acknowledgedRisks: boolean;
  approvedDailyAed: number | null; approvedCapAed: number | null; invalidatedReason: string | null; consumedAt: string | null;
}
export interface MetricsTotals { spendAed: number; impressions: number; clicks: number; conversions: number; revenueAed: number; ctr: number | null; cpcAed: number | null; cpaAed: number | null; roas: number | null }

export interface CampaignDetailResponse {
  campaign: Campaign;
  product: { id: string; sku: string; name: string; category: string | null; description: string | null; priceAed: number; status: string; archived: boolean };
  economics: EconomicsView | null;
  risks: Risk[];
  adSets: AdSet[];
  creatives: Creative[];
  approvals: Approval[];
  statusHistory: { id: number; from: string | null; to: string; actor: string; reason: string | null; version: number; at: string }[];
  simulated: { totals: MetricsTotals; spentAed: number; capUsedPct: number; source: 'simulated'; notice: string };
}

export interface MetricRow { date: string; spendAed: number; impressions: number; clicks: number; conversions: number; revenueAed: number; source: 'simulated' | 'live' }
export interface CampaignMetricsResponse { source: 'simulated'; notice: string; live: null; days: number; rows: MetricRow[]; totals: MetricsTotals }

export interface ReportResponse {
  source: 'simulated'; notice: string; days: number; totals: MetricsTotals;
  campaigns: ({ id: string; name: string; status: CampaignStatus; objective: Objective; productName: string; dailyBudgetAed: number; totalBudgetCapAed: number; lifetimeSpendAed: number; capUsedPct: number } & MetricsTotals)[];
}

export interface Audience {
  id: string; name: string; description: string | null; ageMin: number; ageMax: number; genders: string[]; locations: string[]; interests: string[]; rationale: string | null;
  source: string; createdAt: string; archivedAt: string | null; campaignCount: number;
}

export interface PlannedCopy { name: string; headline: string; primaryText: string; callToAction: 'SHOP_NOW' | 'LEARN_MORE' | 'MESSAGE_US'; claims: { kind: string; text: string; source: string }[]; issues: ClaimIssue[] }
export interface PlanResponse {
  plan: {
    provider: string; label: string; isLanguageModel: false; objective: Objective; productId: string; suggestedName: string; copyVariants: PlannedCopy[]; creativeBriefs: string[];
    audience: { name: string; ageMin: number; ageMax: number; genders: string[]; locations: string[]; interests: string[]; rationale: string };
    budget: { dailyAed: number; durationDays: number; totalCapAed: number; rationale: string }; risks: Risk[]; assumptions: string[]; missingInformation: string[];
  };
  product: { id: string; sku: string; name: string; category: string | null; priceAed: number; status: string };
  economics: EconomicsView | null;
  proposal: { name: string; objective: Objective; productId: string; dailyBudgetAed: number; totalBudgetCapAed: number; startDate: string; endDate: string };
}

export interface MarketingSettings { maxCampaignDailyAed: number; maxCampaignTotalAed: number; maxActiveDailyAed: number; alertThresholdPct: number }
export interface ProviderInfo {
  mode: string; provider: string; demoMode: boolean; notice: string;
  live: { ready: boolean; enabledInThisBuild: boolean; missingCredentials: string[]; required: { env: string; what: string }[] };
  planner: { name: string; isLanguageModel: boolean; label: string };
}

// ---- Phase 5: orders and operations --------------------------------------------------------------------------------
export type OrderStatus = 'draft' | 'confirmed' | 'processing' | 'ready_to_ship' | 'shipped' | 'delivered' | 'cancelled' | 'return_requested' | 'returned';

export interface Order {
  id: string; orderNumber: string; status: OrderStatus; statusLabel: string; source: string; externalId: string | null; demoSource: boolean;
  customer: { name: string; phone: string; email: string | null }; delivery: { address: string; emirate: string }; leadId: string | null;
  subtotalAed: number; discountAed: number; deliveryChargeAed: number; totalAed: number;
  payment: { method: string; status: string; note: string | null }; notes: string | null; cancelReason: string | null;
  createdAt: string; updatedAt: string; confirmedAt: string | null; shippedAt: string | null; deliveredAt: string | null; cancelledAt: string | null;
  allowedTransitions: OrderStatus[];
  itemCount?: number; units?: number; shipmentStatus?: string | null; delayed?: boolean; shipment?: Shipment | null;
}
export interface OrderItem { id: string; productId: string; sku: string; name: string; description: string | null; unitPriceAed: number; quantity: number; lineTotalAed: number }
export interface Shipment {
  id: string; orderId: string; carrier: string; trackingNumber: string | null; status: 'packed' | 'in_transit' | 'out_for_delivery' | 'delivered' | 'exception' | 'cancelled'; simulated: boolean;
  packedAt: string | null; shippedAt: string | null; deliveredAt: string | null; expectedDeliveryDate: string | null;
  exception: { kind: string; note: string | null; at: string | null } | null;
  lastException: { kind: string; note: string | null; at: string | null; resolvedAt: string | null } | null; lastEventAt: string;
}
export interface OpsEvent { id: number; event: string; from: string | null; to: string | null; actor: string; note: string | null; at: string }
export interface OrderDetailResponse {
  order: Order; items: OrderItem[]; shipment: Shipment | null;
  returns: { id: string; status: string; reasonCode: string; refundAmountAed: number; requestedAt: string }[];
  complaints: { id: string; subject: string; status: string; severity: string; createdAt: string }[];
  history: OpsEvent[]; snapshotNote: string; unchanged?: boolean; reused?: boolean;
}
export interface CustomerView {
  orderNumber: string; status: string; placedAt: string; items: { name: string; quantity: number; unitPriceAed: number; lineTotalAed: number }[];
  subtotalAed: number; discountAed: number; deliveryChargeAed: number; totalAed: number; paymentMethod: string; paymentStatus: string;
  delivery: { name: string; address: string; emirate: string }; tracking: { carrier: string; trackingNumber: string | null; status: string; expectedDeliveryDate: string | null; simulated: boolean } | null;
}
export interface FulfilmentQueue { toProcess: Order[]; processing: Order[]; readyToShip: Order[]; inTransit: Order[]; delayedCount: number }
export interface InventoryRow { productId: string; sku: string; name: string; category: string | null; archived: boolean; onHand: number; reserved: number; available: number; reorderLevel: number; tracked: boolean; lowStock: boolean; outOfStock: boolean }
export interface Movement { id: string; kind: string; quantity: number; onHandAfter: number; reservedAfter: number; orderId: string | null; orderNumber: string | null; reason: string | null; actor: string; createdAt: string }

export type ReturnStatus = 'requested' | 'approved' | 'rejected' | 'refund_simulated' | 'completed' | 'withdrawn';
export interface ReturnCase {
  id: string; orderId: string; orderNumber: string; kind: string; reasonCode: string; reasonLabel: string; reasonText: string | null; status: ReturnStatus; statusLabel: string; stageNote: string;
  refundAmountAed: number; restock: boolean; assignedTo: string | null; assigneeName: string | null; requestedAt: string; decidedAt: string | null; decidedByName: string | null; decisionNote: string | null;
  refund: { reference: string; simulated: boolean; at: string | null } | null; completedAt: string | null;
}
export interface ReturnDetailResponse { return: ReturnCase; items: { id: string; name: string; sku: string; quantity: number; unitPriceAed: number }[]; history: OpsEvent[]; paymentMode: 'demo' | 'live' }
export interface Complaint {
  id: string; subject: string; description: string; category: string; severity: 'low' | 'medium' | 'high'; status: 'open' | 'investigating' | 'resolved' | 'closed';
  orderId: string | null; orderNumber: string | null; leadId: string | null; assignedTo: string | null; assigneeName: string | null; resolution: string | null;
  createdBy: string | null; createdAt: string; updatedAt: string; resolvedAt: string | null; open: boolean;
}
export interface ComplaintDetailResponse { complaint: Complaint; history: OpsEvent[] }
export interface Member { id: string; name: string; role: Role }

export interface OperationsSummary {
  asOf: string; date: string; thresholds: { confirmedHours: number; processingHours: number; readyToShipHours: number; complaintHours: number; returnHours: number; delayedDays: number };
  orders: { byStatus: Record<string, number>; open: number; awaitingAction: number; awaitingBreakdown: { confirmed: number; processing: number; readyToShip: number }; createdToday: number; bookedTodayAed: number; deliveredToday: number; cancelledToday: number };
  inventory: { tracked: number; untracked: number; lowStock: number; outOfStock: number; unitsOnHand: number; unitsReserved: number };
  fulfilment: { toPack: number; readyToShip: number; inTransit: number; delayed: number; exceptions: number };
  returns: { open: number; awaitingDecision: number; approved: number; refundSimulated: number; completed: number };
  complaints: { open: number; overdue: number; highSeverity: number };
  providers: { shipping: string; payment: string; store: string };
  unannounced: number;
}
export interface OpsProviders {
  thresholds: OperationsSummary['thresholds'];
  providers: { provider: string; mode: 'mock' | 'live' | 'disabled'; demoMode: boolean; adapter: string; missingCredentials: string[]; required: { env: string; what: string }[]; liveEnabledInThisBuild: boolean }[];
  notice: string;
}
export interface DailySummary { date: string; generatedAt: string; payload: OperationsSummary }

// ---- workflow, integrations, quotes (contracts owned by packages/shared/src/workflow.ts) ----
export type { StageKey, StageState, WorkflowEvidence, WorkflowStage, NextAction, WorkflowResponse, IntegrationInfo, QuoteComparisonRow } from '@nexa/shared';
export interface IntegrationTestResult { provider: string; ok: boolean; result: string; message: string; testedAt: string }

export interface SalesReport {
  days: number; from: string; to: string;
  series: { date: string; orders: number; revenueAed: number; demoOrders: number; demoRevenueAed: number }[];
  totals: { orders: number; revenueAed: number; demoOrders: number; demoRevenueAed: number; deliveredOrders: number; cancelledOrders: number; averageOrderAed: number | null };
  byProduct: { productId: string; name: string; units: number; revenueAed: number }[];
  attribution: { available: boolean; reason: string }; notes: string[];
}

/** marginPct is a ratio (0.35 = 35%). Multiply by 100 to show it. */
export interface ProductEconomicsSummary { landedCostAed: number; marginPct: number; breakEvenCpaAed: number; basis: 'verified' | 'estimate' | 'assumption'; shippingEntered: boolean }
