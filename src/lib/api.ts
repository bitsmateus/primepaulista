import { Device, Accessory, Customer, Sale, CartItem, PaymentEntry, PaymentMethod, Seller } from "@/types/inventory";
import { ServiceOrder, OSEvent, NotificationStatus } from "@/types/serviceOrder";
import type { OsMessagesSettings } from "@/lib/osMessages";
import { Lead, FunnelColumn, MessageLog, LeadTask } from "@/types/crm";
import { Expense, Sangria, SellerCommissionConfig } from "@/types/financial";
import { Quote, QuoteInput, QuoteItem, QuoteStatus } from "@/types/quote";
import type { Role } from "@/lib/permissions";
import type { AuditStatus, ReconciliationFilters, ReconciliationRow, StatusSummary } from "@/lib/reconciliation";
import { cleanFilters, filtersToQuery } from "@/lib/reconciliation";
import type { PlanningTask } from "@/lib/planningView";
import type { KeywordRule, RuleAction } from "@/lib/keywordRules";

const API_URL = import.meta.env.VITE_API_URL ?? "http://localhost:3333";
const TOKEN_KEY = "pp_token";

export function getToken() {
  return localStorage.getItem(TOKEN_KEY);
}
export function setToken(token: string) {
  localStorage.setItem(TOKEN_KEY, token);
}
export function clearToken() {
  localStorage.removeItem(TOKEN_KEY);
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const token = getToken();
  const isFormData = options.body instanceof FormData;
  const res = await fetch(`${API_URL}${path}`, {
    ...options,
    headers: {
      // JSON só quando há corpo e não é upload de arquivo (FormData define seu próprio header)
      ...(options.body && !isFormData ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers ?? {}),
    },
  });

  if (res.status === 401) {
    clearToken();
    // Avisa a aplicação para deslogar/redirecionar
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("pp:unauthorized"));
    }
    throw new ApiError(401, "Sessão expirada");
  }

  const data = res.headers.get("content-type")?.includes("application/json")
    ? await res.json()
    : null;

  if (!res.ok) {
    throw new ApiError(res.status, data?.error ?? "Erro na requisição");
  }
  return data as T;
}

// ---- Tipos de usuário ----
export type UserRole = Role;

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  role: UserRole;
}

export interface ManagedUser {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  active: boolean;
  phone?: string | null; // WhatsApp (lembretes do planejamento)
  createdAt?: string;
}

// ---- Mapeamento de dados (banco → tipos do front) ----
type DeviceRow = Omit<Device, "cost" | "salePrice" | "createdAt" | "entryDate" | "checkedAt"> & {
  cost: string;
  salePrice: string | null;
  entryDate: string | null;
  checkedAt: string | null;
  createdAt: string;
};
type AccessoryRow = Omit<Accessory, "cost" | "price" | "createdAt"> & {
  cost: string;
  price: string | null;
  createdAt: string;
};

type CustomerRow = Omit<Customer, "createdAt"> & { createdAt: string; leadOrigin: string | null };

function mapDevice(r: DeviceRow): Device {
  return {
    ...r,
    cost: Number(r.cost),
    salePrice: r.salePrice !== null ? Number(r.salePrice) : undefined,
    serialImei: r.serialImei ?? "",
    imei2: r.imei2 ?? "",
    serial: r.serial ?? "",
    internalSerial: r.internalSerial ?? "",
    supplier: r.supplier ?? "",
    brand: r.brand || "Apple",
    location: r.location || "Estoque",
    entryDate: r.entryDate ? new Date(r.entryDate) : undefined,
    checkedAt: r.checkedAt ? new Date(r.checkedAt) : undefined,
    notes: r.notes ?? "",
    createdAt: new Date(r.createdAt),
  };
}
function mapCustomer(r: CustomerRow): Customer {
  return {
    ...r,
    cpf: r.cpf ?? "",
    whatsapp: r.whatsapp ?? "",
    birthday: r.birthday ?? "",
    leadOrigin: (r.leadOrigin ?? "Instagram") as Customer["leadOrigin"],
    notes: r.notes ?? "",
    createdAt: new Date(r.createdAt),
  };
}

// Ordem de Serviço: banco usa colunas planas (checklist separado) e numeric como string
interface ServiceOrderRow {
  id: string;
  customerId: string | null;
  customerName: string;
  customerPhone: string | null;
  customerCpf: string | null;
  model: string;
  color: string | null;
  serialImei: string | null;
  imei2: string | null;
  serial: string | null;
  batteryHealth: number | null;
  reportedIssue: string;
  technicalNotes: string | null;
  checklistCapa: boolean;
  checklistChip: boolean;
  checklistCarregador: boolean;
  status: ServiceOrder["status"];
  priority: ServiceOrder["priority"];
  partCost: string;
  laborCost: string;
  partDescription: string | null;
  partFromStock: boolean;
  stockAccessoryId: string | null;
  chargedAmount: string;
  taxes: string;
  origin?: ServiceOrder["origin"] | null;
  deviceId?: string | null;
  costResponsibility?: ServiceOrder["costResponsibility"] | null;
  sentEvents?: OSEvent[] | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface OsNotifyResult {
  id: string;
  status: NotificationStatus;
  error: string | null;
  event: OSEvent;
}
export interface OsNotification {
  id: string;
  osId: string;
  event: OSEvent;
  phone: string;
  message: string;
  status: NotificationStatus;
  error: string | null;
  createdAt: Date;
  createdByName: string | null;
  customerName?: string;
  model?: string;
}
interface OsNotificationRaw extends Omit<OsNotification, "createdAt"> {
  createdAt: string;
}
function mapOsNotification(r: OsNotificationRaw): OsNotification {
  return { ...r, createdAt: new Date(r.createdAt) };
}
// Resultado de criar/editar OS: a OS + o que aconteceu com o aviso por WhatsApp (se houve)
export interface OsMutationResult {
  order: ServiceOrder;
  notification: OsNotifyResult | null;
}

function mapServiceOrder(r: ServiceOrderRow): ServiceOrder {
  return {
    id: r.id,
    customerId: r.customerId ?? undefined,
    customerName: r.customerName,
    customerPhone: r.customerPhone ?? "",
    customerCpf: r.customerCpf ?? "",
    model: r.model,
    color: r.color ?? "",
    serialImei: r.serialImei ?? "",
    imei2: r.imei2 ?? "",
    serial: r.serial ?? "",
    batteryHealth: r.batteryHealth ?? 0,
    reportedIssue: r.reportedIssue,
    technicalNotes: r.technicalNotes ?? "",
    checklist: {
      capa: r.checklistCapa,
      chip: r.checklistChip,
      carregador: r.checklistCarregador,
    },
    status: r.status,
    priority: r.priority,
    partCost: Number(r.partCost),
    laborCost: Number(r.laborCost),
    partDescription: r.partDescription ?? "",
    partFromStock: r.partFromStock,
    stockAccessoryId: r.stockAccessoryId ?? undefined,
    chargedAmount: Number(r.chargedAmount),
    taxes: Number(r.taxes),
    origin: r.origin ?? "Cliente",
    deviceId: r.deviceId ?? undefined,
    costResponsibility: r.costResponsibility ?? "Cliente",
    sentEvents: r.sentEvents ?? [],
    createdAt: new Date(r.createdAt),
    updatedAt: new Date(r.updatedAt),
    completedAt: r.completedAt ? new Date(r.completedAt) : undefined,
  };
}

// Achata o ServiceOrder do front para o formato que a API espera (checklist separado)
function serviceOrderToWire(o: Partial<ServiceOrder>): Record<string, unknown> {
  const { checklist, ...rest } = o;
  const wire: Record<string, unknown> = { ...rest };
  if (checklist) {
    wire.checklistCapa = checklist.capa;
    wire.checklistChip = checklist.chip;
    wire.checklistCarregador = checklist.carregador;
  }
  // Datas e id não são enviados; o servidor controla
  delete wire.id;
  delete wire.createdAt;
  delete wire.updatedAt;
  delete wire.completedAt;
  delete wire.sentEvents;
  return wire;
}
function mapAccessory(r: AccessoryRow): Accessory {
  return {
    ...r,
    cost: Number(r.cost),
    price: r.price !== null ? Number(r.price) : undefined,
    subcategory: (r.subcategory ?? "") as Accessory["subcategory"],
    compatibleModel: r.compatibleModel ?? "",
    barcode: r.barcode ?? "",
    createdAt: new Date(r.createdAt),
  };
}

export interface DeviceHistory {
  movements: Array<{
    id: string;
    movementType: "entrada" | "saida";
    quantity: number;
    reason: string | null;
    createdAt: Date;
    userName: string | null;
  }>;
  sales: Array<{
    saleId: string;
    createdAt: Date;
    returnedAt: Date | null;
    sellerName: string | null;
    price: number;
    warrantyDays: number;
    customerName: string | null;
  }>;
}
// Formato cru da API (datas e numeric como string)
interface DeviceHistoryRaw {
  movements: Array<Omit<DeviceHistory["movements"][number], "createdAt"> & { createdAt: string }>;
  sales: Array<
    Omit<DeviceHistory["sales"][number], "createdAt" | "returnedAt" | "price"> & {
      createdAt: string;
      returnedAt: string | null;
      price: string;
    }
  >;
}

export const api = {
  // Auth
  login: (email: string, password: string) =>
    request<{ token: string; user: AuthUser }>("/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    }),
  me: () => request<{ user: AuthUser }>("/auth/me"),
  getBranding: () => request<{ name: string; slogan: string; logoDataUrl: string }>("/auth/branding"),
  // Conta: trocar a própria senha / conferir a senha (desbloqueio de tela)
  changePassword: (input: { currentPassword: string; newPassword: string; confirmPassword: string }) =>
    request<{ ok: true }>("/auth/change-password", { method: "POST", body: JSON.stringify(input) }),
  verifyPassword: (password: string) =>
    request<{ ok: true }>("/auth/verify-password", { method: "POST", body: JSON.stringify({ password }) }),

  // Notificações (contadores de eventos acionáveis; conteúdo por cargo)
  notificationsSummary: () => request<NotificationsSummary>("/notifications/summary"),

  // Conferência financeira (conciliação de pagamentos)
  listReconciliation: (f: ReconciliationFilters, page: { limit: number; offset: number }) =>
    request<{ payments: ReconciliationRowWire[]; total: number; totalAmount: number; summary: StatusSummary; sellers: string[] }>(
      `/reconciliation${filtersToQuery(f, page)}`
    ).then((d) => ({ ...d, payments: d.payments.map(mapReconciliationRow) })),
  reconciliationSummary: (f: ReconciliationFilters) =>
    request<{ summary: StatusSummary }>(`/reconciliation/summary${filtersToQuery(f)}`).then((d) => d.summary),
  exportReconciliation: (f: ReconciliationFilters) =>
    request<{ payments: ReconciliationRowWire[] }>(`/reconciliation/export${filtersToQuery(f)}`).then((d) => d.payments.map(mapReconciliationRow)),
  setPaymentAudit: (id: string, patch: { status?: AuditStatus; note?: string }) =>
    request<{ ok: true; changed: boolean }>(`/reconciliation/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  bulkPaymentAudit: (input: { status: AuditStatus; ids?: string[]; filter?: ReconciliationFilters; note?: string }) =>
    request<{ ok: true; updated: number; matched: number; unchanged: number }>("/reconciliation/bulk", { method: "POST", body: JSON.stringify({ ...input, ...(input.filter ? { filter: cleanFilters(input.filter) } : {}) }) }),

  // Planejamento semanal
  listPlanningTasks: (weekStart: string) =>
    request<{ tasks: PlanningTaskWire[]; canManage: boolean }>(`/planning/tasks?weekStart=${weekStart}`).then((d) => ({ canManage: d.canManage, tasks: d.tasks.map(mapPlanningTask) })),
  planningAssignees: () =>
    request<{ assignees: { id: string; name: string; role: UserRole; hasPhone: boolean }[] }>("/planning/assignees").then((d) => d.assignees),
  createPlanningTask: (input: PlanningTaskInput) =>
    request<{ task: PlanningTaskWire; whatsapp: WhatsappOutcome | null }>("/planning/tasks", { method: "POST", body: JSON.stringify(input) }).then((d) => ({ task: mapPlanningTask(d.task), whatsapp: d.whatsapp })),
  updatePlanningTask: (id: string, patch: Partial<PlanningTaskInput> & { done?: boolean }) =>
    request<{ task: PlanningTaskWire; whatsapp: WhatsappOutcome | null }>(`/planning/tasks/${id}`, { method: "PATCH", body: JSON.stringify(patch) }).then((d) => ({ task: mapPlanningTask(d.task), whatsapp: d.whatsapp })),
  remindPlanningTask: (id: string) =>
    request<{ task: PlanningTaskWire; whatsapp: WhatsappOutcome | null }>(`/planning/tasks/${id}/remind`, { method: "POST", body: JSON.stringify({}) }).then((d) => ({ task: mapPlanningTask(d.task), whatsapp: d.whatsapp })),
  deletePlanningTask: (id: string) => request<{ ok: true }>(`/planning/tasks/${id}`, { method: "DELETE" }),

  // Fornecedores
  listSuppliers: (params: { q?: string; active?: boolean } = {}) => {
    const qs = new URLSearchParams();
    if (params.q) qs.set("q", params.q);
    if (params.active !== undefined) qs.set("active", String(params.active));
    const q = qs.toString();
    return request<{ suppliers: Supplier[] }>(`/suppliers${q ? `?${q}` : ""}`).then((d) => d.suppliers);
  },
  getSupplier: (id: string) => request<SupplierDetailRaw>(`/suppliers/${id}`),
  createSupplier: (input: SupplierInput) =>
    request<{ supplier: Supplier }>("/suppliers", { method: "POST", body: JSON.stringify(input) }).then((d) => d.supplier),
  updateSupplier: (id: string, patch: Partial<SupplierInput>) =>
    request<{ supplier: Supplier }>(`/suppliers/${id}`, { method: "PATCH", body: JSON.stringify(patch) }).then((d) => d.supplier),
  deleteSupplier: (id: string) => request<{ ok: true }>(`/suppliers/${id}`, { method: "DELETE" }),

  // Auditoria (somente leitura)
  listAuditLogs: (f: AuditFilters) =>
    request<{ logs: AuditLogRow[]; total: number; limit: number; offset: number }>(`/audit-logs?${auditQuery(f)}`),
  auditFilters: () => request<{ users: { id: string; name: string }[]; actions: string[]; entities: string[] }>("/audit-logs/filters"),
  exportAuditCsv: async (f: AuditFilters): Promise<Blob> => {
    const token = getToken();
    const res = await fetch(`${API_URL}/audit-logs/export?${auditQuery({ ...f, limit: undefined, offset: undefined })}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) throw new ApiError(res.status, "Não foi possível exportar.");
    return res.blob();
  },

  // Variáveis customizadas (admin) e backup
  listCustomVars: () => request<{ variables: CustomVarRow[] }>("/custom-vars").then((d) => d.variables),
  saveCustomVar: (name: string, value: string) =>
    request<{ ok: true }>(`/custom-vars/${encodeURIComponent(name)}`, { method: "PUT", body: JSON.stringify({ value }) }),
  deleteCustomVar: (name: string) => request<{ ok: true }>(`/custom-vars/${encodeURIComponent(name)}`, { method: "DELETE" }),
  revealCustomVar: (name: string) =>
    request<{ name: string; value: string }>(`/custom-vars/${encodeURIComponent(name)}/reveal`, { method: "POST" }).then((d) => d.value),
  exportBackup: async (): Promise<Blob> => {
    const token = getToken();
    const res = await fetch(`${API_URL}/backup/export`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!res.ok) throw new ApiError(res.status, "Não foi possível exportar o backup.");
    return res.blob();
  },
  restoreSettings: (settings: Record<string, unknown>) =>
    request<{ restored: string[]; ignored: string[]; invalid: { key: string; error: string }[] }>("/backup/restore-settings", {
      method: "POST",
      body: JSON.stringify({ settings }),
    }),

  // Usuários (admin)
  listUsers: () => request<{ users: ManagedUser[] }>("/users").then((d) => d.users),
  createUser: (input: { name: string; email: string; password: string; role: UserRole; phone?: string }) =>
    request<{ user: AuthUser }>("/users", {
      method: "POST",
      body: JSON.stringify(input),
    }).then((d) => d.user),
  updateUser: (
    id: string,
    patch: { name?: string; role?: UserRole; active?: boolean; password?: string; phone?: string }
  ) =>
    request<{ user: ManagedUser }>(`/users/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }).then((d) => d.user),

  // Devices
  listDevices: () =>
    request<{ devices: DeviceRow[] }>("/devices").then((d) => d.devices.map(mapDevice)),
  createDevice: (input: Omit<Device, "id" | "createdAt">) =>
    request<{ device: DeviceRow }>("/devices", {
      method: "POST",
      body: JSON.stringify(input),
    }).then((d) => mapDevice(d.device)),
  updateDevice: (id: string, patch: Partial<Omit<Device, "id" | "createdAt">>) =>
    request<{ device: DeviceRow }>(`/devices/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }).then((d) => mapDevice(d.device)),
  deleteDevice: (id: string) =>
    request<{ ok: true }>(`/devices/${id}`, { method: "DELETE" }),
  importDevices: (devices: Array<Omit<Device, "id" | "createdAt" | "checkedAt">>, replaceStock: boolean) =>
    request<{ created: number; removed: number; suppliersCreated: number; skipped: { index: number; reason: string }[] }>(
      "/devices/import",
      { method: "POST", body: JSON.stringify({ devices, replaceStock }) }
    ),
  clearDeviceSalePrices: () =>
    request<{ updated: number }>("/devices/bulk/clear-sale-price", { method: "POST" }),
  renameDeviceModel: (category: string, from: string, to: string) =>
    request<{ updated: number }>("/devices/bulk/rename-model", {
      method: "POST",
      body: JSON.stringify({ category, from, to }),
    }),
  moveDevices: (ids: string[], location: string) =>
    request<{ updated: number }>("/devices/bulk/move-location", {
      method: "POST",
      body: JSON.stringify({ ids, location }),
    }),
  stockCheck: (ids: string[]) =>
    request<{ updated: number }>("/devices/stock-check", {
      method: "POST",
      body: JSON.stringify({ ids }),
    }),
  stockCheckReset: () =>
    request<{ cleared: number }>("/devices/stock-check/reset", { method: "POST" }),
  deviceHistory: (id: string) =>
    request<DeviceHistoryRaw>(`/devices/${id}/history`).then((d): DeviceHistory => ({
      movements: d.movements.map((m) => ({ ...m, createdAt: new Date(m.createdAt) })),
      sales: d.sales.map((v) => ({
        ...v,
        price: Number(v.price),
        createdAt: new Date(v.createdAt),
        returnedAt: v.returnedAt ? new Date(v.returnedAt) : null,
      })),
    })),

  // Fotos do aparelho
  listDevicePhotos: (deviceId: string) =>
    request<{ photos: DevicePhoto[] }>(`/devices/${deviceId}/photos`).then((d) => d.photos),
  uploadDevicePhoto: (deviceId: string, file: File) => {
    const form = new FormData();
    form.append("file", file);
    return request<{ photo: DevicePhoto }>(`/devices/${deviceId}/photos`, {
      method: "POST",
      body: form,
    }).then((d) => d.photo);
  },
  deleteDevicePhoto: (deviceId: string, photoId: string) =>
    request<{ ok: true }>(`/devices/${deviceId}/photos/${photoId}`, { method: "DELETE" }),

  // Accessories
  listAccessories: () =>
    request<{ accessories: AccessoryRow[] }>("/accessories").then((d) =>
      d.accessories.map(mapAccessory)
    ),
  createAccessory: (input: Omit<Accessory, "id" | "createdAt">) =>
    request<{ accessory: AccessoryRow }>("/accessories", {
      method: "POST",
      body: JSON.stringify(input),
    }).then((d) => mapAccessory(d.accessory)),
  updateAccessory: (id: string, patch: Partial<Omit<Accessory, "id" | "createdAt">>) =>
    request<{ accessory: AccessoryRow }>(`/accessories/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }).then((d) => mapAccessory(d.accessory)),
  deleteAccessory: (id: string) =>
    request<{ ok: true }>(`/accessories/${id}`, { method: "DELETE" }),

  // Customers
  listCustomers: () =>
    request<{ customers: CustomerRow[] }>("/customers").then((d) =>
      d.customers.map(mapCustomer)
    ),
  createCustomer: (input: Omit<Customer, "id" | "createdAt">) =>
    request<{ customer: CustomerRow }>("/customers", {
      method: "POST",
      body: JSON.stringify(input),
    }).then((d) => mapCustomer(d.customer)),
  updateCustomer: (id: string, patch: Partial<Omit<Customer, "id" | "createdAt">>) =>
    request<{ customer: CustomerRow }>(`/customers/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }).then((d) => mapCustomer(d.customer)),
  deleteCustomer: (id: string) =>
    request<{ ok: true }>(`/customers/${id}`, { method: "DELETE" }),

  importCustomers: (rows: Array<{ name: string; cpf: string; whatsapp: string; birthday: string; leadOrigin?: string }>) =>
    request<{ created: number; ignored: number }>("/customers/import", {
      method: "POST",
      body: JSON.stringify({ customers: rows }),
    }),

  // Orçamentos
  listQuotes: () => request<{ quotes: QuoteRow[] }>("/quotes").then((d) => d.quotes.map(mapQuote)),
  getQuote: (id: string) => request<{ quote: QuoteRow }>(`/quotes/${id}`).then((d) => mapQuote(d.quote)),
  createQuote: (input: QuoteInput) =>
    request<{ quote: QuoteRow }>("/quotes", { method: "POST", body: JSON.stringify(quoteToWire(input)) }).then((d) => mapQuote(d.quote)),
  updateQuote: (id: string, input: QuoteInput) =>
    request<{ quote: QuoteRow }>(`/quotes/${id}`, { method: "PATCH", body: JSON.stringify(quoteToWire(input)) }).then((d) => mapQuote(d.quote)),
  setQuoteStatus: (id: string, status: Exclude<QuoteStatus, "Convertido">) =>
    request<{ quote: QuoteRow }>(`/quotes/${id}/status`, { method: "POST", body: JSON.stringify({ status }) }).then((d) => mapQuote(d.quote)),
  deleteQuote: (id: string) => request<{ ok: true }>(`/quotes/${id}`, { method: "DELETE" }),

  // Sales
  createSale: (input: SalePayload) =>
    request<{ saleId: string; saleNumber?: number }>("/sales", {
      method: "POST",
      body: JSON.stringify(input),
    }).then((d) => ({ saleId: d.saleId, saleNumber: d.saleNumber })),
  listSalesFull: () =>
    request<{ sales: SaleFullRow[] }>("/sales/full").then((d) => d.sales.map(mapSaleFull)),
  returnSale: (id: string, reason: string) =>
    request<{ ok: true }>(`/sales/${id}/return`, {
      method: "POST",
      body: JSON.stringify({ reason }),
    }),
  exchangeSaleDevice: (id: string, input: SaleExchangeInput) =>
    request<{ ok: true }>(`/sales/${id}/exchange`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateSale: (id: string, patch: SaleUpdate) =>
    request<{ ok: true }>(`/sales/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  listSaleAttachments: (id: string) =>
    request<{ attachments: SaleAttachment[] }>(`/sales/${id}/attachments`).then((d) => d.attachments),
  uploadSaleAttachment: (id: string, file: File) => {
    const fd = new FormData();
    fd.append("file", file);
    return request<{ attachment: SaleAttachment }>(`/sales/${id}/attachments`, { method: "POST", body: fd }).then((d) => d.attachment);
  },
  deleteSaleAttachment: (id: string, attId: string) =>
    request<{ ok: true }>(`/sales/${id}/attachments/${attId}`, { method: "DELETE" }),

  // Service Orders
  listServiceOrders: () =>
    request<{ serviceOrders: ServiceOrderRow[] }>("/service-orders").then((d) =>
      d.serviceOrders.map(mapServiceOrder)
    ),
  createServiceOrder: (input: Omit<ServiceOrder, "id" | "createdAt" | "updatedAt">) =>
    request<{ serviceOrder: ServiceOrderRow; notification?: OsNotifyResult | null }>("/service-orders", {
      method: "POST",
      body: JSON.stringify(serviceOrderToWire(input)),
    }).then((d): OsMutationResult => ({ order: mapServiceOrder(d.serviceOrder), notification: d.notification ?? null })),
  updateServiceOrder: (id: string, patch: Partial<ServiceOrder>) =>
    request<{ serviceOrder: ServiceOrderRow; notification?: OsNotifyResult | null }>(`/service-orders/${id}`, {
      method: "PATCH",
      body: JSON.stringify(serviceOrderToWire(patch)),
    }).then((d): OsMutationResult => ({ order: mapServiceOrder(d.serviceOrder), notification: d.notification ?? null })),
  deleteServiceOrder: (id: string) =>
    request<{ ok: true }>(`/service-orders/${id}`, { method: "DELETE" }),
  // Notificações de WhatsApp da OS
  listOsNotifications: (params: { status?: NotificationStatus; limit?: number } = {}) => {
    const qs = new URLSearchParams();
    if (params.status) qs.set("status", params.status);
    if (params.limit) qs.set("limit", String(params.limit));
    const q = qs.toString();
    return request<{ notifications: OsNotificationRaw[] }>(`/os-notifications${q ? `?${q}` : ""}`).then((d) =>
      d.notifications.map(mapOsNotification)
    );
  },
  listOrderNotifications: (osId: string) =>
    request<{ notifications: OsNotificationRaw[] }>(`/service-orders/${osId}/notifications`).then((d) =>
      d.notifications.map(mapOsNotification)
    ),
  notifyServiceOrder: (osId: string, event?: OSEvent) =>
    request<{ notification: OsNotifyResult; sentEvents: OSEvent[] }>(`/service-orders/${osId}/notify`, {
      method: "POST",
      body: JSON.stringify(event ? { event } : {}),
    }),
  // Configurações da loja (genérico): só chaves registradas no servidor
  getSettingsBundle: () =>
    request<{
      store: import("@/lib/storeSettings").StoreSettings;
      logo: { dataUrl: string };
      warranty_terms: import("@/lib/warrantyTerms").WarrantyTerms;
      security: { autoLockMinutes: number };
    }>("/settings-bundle"),
  getSetting: <T>(key: string) => request<{ key: string; value: T }>(`/settings/${key}`).then((d) => d.value),
  saveSetting: <T>(key: string, value: T) =>
    request<{ key: string; value: T }>(`/settings/${key}`, { method: "PUT", body: JSON.stringify(value) }).then((d) => d.value),
  getOsMessages: () =>
    request<{ key: string; value: OsMessagesSettings }>("/settings/os_messages").then((d) => d.value),
  saveOsMessages: (v: OsMessagesSettings) =>
    request<{ key: string; value: OsMessagesSettings }>("/settings/os_messages", {
      method: "PUT",
      body: JSON.stringify(v),
    }).then((d) => d.value),

  // Fotos da OS (antes/depois)
  listOrderPhotos: (osId: string) =>
    request<{ photos: OrderPhoto[] }>(`/service-orders/${osId}/photos`).then(
      (d) => d.photos
    ),
  uploadOrderPhoto: (osId: string, type: "antes" | "depois", file: File) => {
    const form = new FormData();
    form.append("file", file);
    return request<{ photo: OrderPhoto }>(
      `/service-orders/${osId}/photos?type=${type}`,
      { method: "POST", body: form }
    ).then((d) => d.photo);
  },
  deleteOrderPhoto: (osId: string, photoId: string) =>
    request<{ ok: true }>(`/service-orders/${osId}/photos/${photoId}`, {
      method: "DELETE",
    }),

  // ===== CRM: funil =====
  listFunnelColumns: () =>
    request<{ funnelColumns: FunnelColumn[] }>("/funnel-columns").then(
      (d) => d.funnelColumns
    ),
  createFunnelColumn: (name: string, color: string) =>
    request<{ funnelColumn: FunnelColumn }>("/funnel-columns", {
      method: "POST",
      body: JSON.stringify({ name, color }),
    }).then((d) => d.funnelColumn),
  updateFunnelColumn: (id: string, patch: { name?: string; color?: string; position?: number }) =>
    request<{ funnelColumn: FunnelColumn }>(`/funnel-columns/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }).then((d) => d.funnelColumn),
  deleteFunnelColumn: (id: string) =>
    request<{ ok: true }>(`/funnel-columns/${id}`, { method: "DELETE" }),
  restoreFunnelDefaults: () =>
    request<{ created: string[]; funnelColumns: FunnelColumn[] }>("/funnel-columns/restore-defaults", { method: "POST", body: JSON.stringify({}) }),
  reorderFunnelColumns: (ids: string[]) =>
    request<{ funnelColumns: FunnelColumn[] }>("/funnel-columns/reorder", { method: "POST", body: JSON.stringify({ ids }) }).then((d) => d.funnelColumns),

  // ===== CRM: leads =====
  listLeads: () =>
    request<{ leads: LeadRow[] }>("/leads").then((d) => d.leads.map(mapLead)),
  createLead: (input: Omit<Lead, "id" | "createdAt">) =>
    request<{ lead: LeadRow }>("/leads", {
      method: "POST",
      body: JSON.stringify(input),
    }).then((d) => mapLead(d.lead)),
  updateLead: (id: string, patch: Partial<Omit<Lead, "id" | "createdAt">>) =>
    request<{ lead: LeadRow }>(`/leads/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }).then((d) => mapLead(d.lead)),
  deleteLead: (id: string) =>
    request<{ ok: true }>(`/leads/${id}`, { method: "DELETE" }),

  // ===== CRM: tarefas / follow-up =====
  listLeadTasks: () =>
    request<{ tasks: LeadTaskRow[] }>("/lead-tasks").then((d) => d.tasks.map(mapLeadTask)),
  createLeadTask: (input: { leadId: string; title: string; dueDate?: string }) =>
    request<{ task: LeadTaskRow }>("/lead-tasks", { method: "POST", body: JSON.stringify(input) }).then((d) => mapLeadTask(d.task)),
  // Tarefa a partir de um contato (sugestão da Agenda): o servidor acha o lead pelo telefone ou cria um
  createTaskFromContact: (input: {
    contact: { name: string; phone: string; origin?: string; stage?: string };
    title: string;
    dueDate?: string;
    sourceKey?: string;
    done?: boolean;
  }) =>
    request<{ task: LeadTaskRow; leadId: string; leadCreated: boolean }>("/lead-tasks", { method: "POST", body: JSON.stringify(input) }).then((d) => ({
      task: mapLeadTask(d.task), leadId: d.leadId, leadCreated: d.leadCreated,
    })),
  updateLeadTask: (id: string, patch: { done?: boolean; title?: string; dueDate?: string | null }) =>
    request<{ task: LeadTaskRow }>(`/lead-tasks/${id}`, { method: "PATCH", body: JSON.stringify(patch) }).then((d) => mapLeadTask(d.task)),
  deleteLeadTask: (id: string) =>
    request<{ ok: true }>(`/lead-tasks/${id}`, { method: "DELETE" }),

  // ===== CRM: logs de mensagens =====
  listMessageLogs: () =>
    request<{ messageLogs: MessageLogRow[] }>("/message-logs").then((d) =>
      d.messageLogs.map(mapMessageLog)
    ),
  markLeadMessagesRead: (leadId: string) =>
    request<{ marked: number }>(`/leads/${leadId}/messages/read`, { method: "POST", body: JSON.stringify({}) }).then((d) => d.marked),
  createMessageLog: (input: Omit<MessageLog, "id" | "sentAt">) =>
    request<{ messageLog: MessageLogRow }>("/message-logs", {
      method: "POST",
      body: JSON.stringify(input),
    }).then((d) => mapMessageLog(d.messageLog)),

  // ===== WhatsApp multinúmero (proxy seguro pelo backend) =====
  listWhatsappInstances: () =>
    request<{ instances: WhatsappInstance[] }>("/whatsapp/instances").then((d) => d.instances),
  createWhatsappInstance: (input: { name: string; apiKey: string; instanceUrl: string; instanceName?: string }) =>
    request<{ instance: WhatsappInstance }>("/whatsapp/instances", {
      method: "POST",
      body: JSON.stringify(input),
    }).then((d) => d.instance),
  updateWhatsappInstance: (id: string, input: Partial<{ name: string; apiKey: string; instanceUrl: string; instanceName: string; active: boolean }>) =>
    request<{ instance: WhatsappInstance }>(`/whatsapp/instances/${id}`, {
      method: "PUT",
      body: JSON.stringify(input),
    }).then((d) => d.instance),
  regenerateWebhookSecret: (id: string) =>
    request<{ instance: WhatsappInstance }>(`/whatsapp/instances/${id}/webhook-secret`, { method: "POST", body: JSON.stringify({}) }).then((d) => d.instance),
  deleteWhatsappInstance: (id: string) =>
    request<{ ok: true }>(`/whatsapp/instances/${id}`, { method: "DELETE" }),
  whatsappStatus: (id: string) =>
    request<{ status: string }>(`/whatsapp/instances/${id}/status`).then((d) => d.status),
  whatsappQrCode: (id: string) =>
    request<{ qrcode: string | null }>(`/whatsapp/instances/${id}/qrcode`).then((d) => d.qrcode),
  whatsappDisconnect: (id: string) =>
    request<{ ok: true }>(`/whatsapp/instances/${id}/disconnect`, { method: "POST" }),
  whatsappRestart: (id: string) =>
    request<{ ok: true }>(`/whatsapp/instances/${id}/restart`, { method: "POST" }),
  whatsappSend: (id: string, phone: string, message: string) =>
    request<{ success: boolean }>(`/whatsapp/instances/${id}/send`, {
      method: "POST",
      body: JSON.stringify({ phone, message }),
    }).then((d) => d.success),
  whatsappSendMedia: (id: string, phone: string, imageUrl: string, caption: string) =>
    request<{ success: boolean }>(`/whatsapp/instances/${id}/send-media`, {
      method: "POST",
      body: JSON.stringify({ phone, imageUrl, caption }),
    }).then((d) => d.success),
  uploadCampaignImage: (file: File) => {
    const fd = new FormData();
    fd.append("file", file);
    return request<{ url: string }>("/whatsapp/campaign-image", { method: "POST", body: fd }).then((d) => d.url);
  },

  // ===== CRM: respostas rápidas =====
  listQuickReplies: () => request<{ quickReplies: QuickReply[] }>("/quick-replies").then((d) => d.quickReplies),
  createQuickReply: (input: QuickReplyInput) =>
    request<{ quickReply: QuickReply }>("/quick-replies", { method: "POST", body: JSON.stringify(input) }).then((d) => d.quickReply),
  updateQuickReply: (id: string, patch: Partial<QuickReplyInput>) =>
    request<{ quickReply: QuickReply }>(`/quick-replies/${id}`, { method: "PATCH", body: JSON.stringify(patch) }).then((d) => d.quickReply),
  deleteQuickReply: (id: string) => request<{ ok: true }>(`/quick-replies/${id}`, { method: "DELETE" }),

  // ===== CRM: respostas automáticas por palavra-chave =====
  listKeywordRules: () => request<{ rules: KeywordRuleView[] }>("/keyword-rules").then((d) => d.rules),
  createKeywordRule: (input: KeywordRuleInput) =>
    request<{ rule: KeywordRule }>("/keyword-rules", { method: "POST", body: JSON.stringify(input) }).then((d) => d.rule),
  updateKeywordRule: (id: string, patch: Partial<KeywordRuleInput>) =>
    request<{ rule: KeywordRule }>(`/keyword-rules/${id}`, { method: "PATCH", body: JSON.stringify(patch) }).then((d) => d.rule),
  deleteKeywordRule: (id: string) => request<{ ok: true }>(`/keyword-rules/${id}`, { method: "DELETE" }),
  reorderKeywordRules: (ids: string[]) =>
    request<{ ok: true }>("/keyword-rules/reorder", { method: "POST", body: JSON.stringify({ ids }) }),
  simulateKeywordRule: (input: { text: string; phone?: string; at?: string }) =>
    request<{ result: KeywordSimulation }>("/keyword-rules/simulate", { method: "POST", body: JSON.stringify(input) }).then((d) => d.result),
  keywordRuleStats: (days = 30) => request<KeywordRuleStats>(`/keyword-rules/stats?days=${days}`),
  keywordRuleHits: (limit = 30) =>
    request<{ hits: KeywordHit[] }>(`/keyword-rules/hits?limit=${limit}`).then((d) => d.hits),

  // ===== IA no atendimento (Fase 5B) =====
  aiStatus: () => request<AiStatus>("/ai/status"),
  aiConfig: () => request<{ config: AiSettingsView; defaults: AiSettingsView; status: AiStatus }>("/ai/config"),
  saveAiConfig: (config: AiSettingsView) =>
    request<{ config: AiSettingsView; status: AiStatus }>("/ai/config", { method: "PUT", body: JSON.stringify(config) }),
  listAiDocuments: () =>
    request<{ documents: AiDocumentRow[] }>("/ai/documents").then((d) => d.documents),
  createAiDocument: (input: AiDocumentInput) =>
    request<{ document: AiDocumentRow }>("/ai/documents", { method: "POST", body: JSON.stringify(input) }).then((d) => d.document),
  updateAiDocument: (id: string, patch: Partial<AiDocumentInput>) =>
    request<{ document: AiDocumentRow }>(`/ai/documents/${id}`, { method: "PATCH", body: JSON.stringify(patch) }).then((d) => d.document),
  deleteAiDocument: (id: string) => request<{ ok: true }>(`/ai/documents/${id}`, { method: "DELETE" }),
  aiSuggest: (input: { leadId: string; message?: string; kind?: AiKind }) =>
    request<{ suggestion: AiSuggestion }>("/ai/suggest", { method: "POST", body: JSON.stringify(input) }).then((d) => d.suggestion),
  aiPlayground: (input: { message: string; kind?: AiKind; phone?: string }) =>
    request<{ result: AiPlaygroundResult }>("/ai/playground", { method: "POST", body: JSON.stringify(input) }).then((d) => d.result),
  aiEventOutcome: (id: string, outcome: "usada" | "enviada_humano" | "descartada") =>
    request<{ ok: true }>(`/ai/events/${id}/outcome`, { method: "POST", body: JSON.stringify({ outcome }) }),
  listAiReviews: (status: "pendente" | "resolvidas" | "todas" = "pendente", limit = 50) =>
    request<{ reviews: AiReviewRow[]; pending: number }>(`/ai/reviews?status=${status}&limit=${limit}`),
  approveAiReview: (id: string, text?: string) =>
    request<{ ok: true; status: "aprovado" | "editado" }>(`/ai/reviews/${id}/approve`, { method: "POST", body: JSON.stringify(text !== undefined ? { text } : {}) }),
  discardAiReview: (id: string) => request<{ ok: true }>(`/ai/reviews/${id}/discard`, { method: "POST", body: JSON.stringify({}) }),
  aiMetrics: (days = 30) => request<AiMetrics>(`/ai/metrics?days=${days}`),

  // ===== CRM automático =====
  listAutomations: () =>
    request<{ automations: Automation[] }>("/automations").then((d) => d.automations),
  updateAutomation: (
    key: string,
    patch: { enabled?: boolean; daysAfter?: number; message?: string }
  ) =>
    request<{ automation: Automation }>(`/automations/${key}`, {
      method: "PUT",
      body: JSON.stringify(patch),
    }).then((d) => d.automation),
  runAutomations: () =>
    request<{ summary: AutomationRunSummary }>("/automations/run", {
      method: "POST",
    }).then((d) => d.summary),

  // ===== Financeiro =====
  listExpenses: () =>
    request<{ expenses: ExpenseRow[] }>("/expenses").then((d) => d.expenses.map(mapExpense)),
  createExpense: (input: Omit<Expense, "id">) =>
    request<{ expense: ExpenseRow }>("/expenses", {
      method: "POST",
      body: JSON.stringify({ ...input, date: input.date.toISOString() }),
    }).then((d) => mapExpense(d.expense)),
  deleteExpense: (id: string) =>
    request<{ ok: true }>(`/expenses/${id}`, { method: "DELETE" }),

  listSangrias: () =>
    request<{ sangrias: SangriaRow[] }>("/sangrias").then((d) => d.sangrias.map(mapSangria)),
  createSangria: (input: Omit<Sangria, "id">) =>
    request<{ sangria: SangriaRow }>("/sangrias", {
      method: "POST",
      body: JSON.stringify({ ...input, date: input.date.toISOString() }),
    }).then((d) => mapSangria(d.sangria)),

  listCommissions: () =>
    request<{ commissions: CommissionRow[] }>("/seller-commissions").then((d) =>
      d.commissions.map(mapCommission)
    ),
  updateCommission: (sellerName: string, patch: { devicePercent?: number; accessoryPercent?: number }) =>
    request<{ commission: CommissionRow }>(`/seller-commissions/${encodeURIComponent(sellerName)}`, {
      method: "PUT",
      body: JSON.stringify(patch),
    }).then((d) => mapCommission(d.commission)),

  listReceivables: () =>
    request<{ receivables: ReceivableRow[] }>("/receivables").then((d) =>
      d.receivables.map(mapReceivable)
    ),
  createReceivable: (input: { customerId?: string; saleId?: string; amount: number; dueDate?: string }) =>
    request<{ receivable: ReceivableRow }>("/receivables", {
      method: "POST",
      body: JSON.stringify(input),
    }).then((d) => mapReceivable(d.receivable)),
  updateReceivableStatus: (id: string, status: Receivable["status"]) =>
    request<{ receivable: ReceivableRow }>(`/receivables/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ status }),
    }).then((d) => mapReceivable(d.receivable)),
  deleteReceivable: (id: string) =>
    request<{ ok: true }>(`/receivables/${id}`, { method: "DELETE" }),

  listPayables: () =>
    request<{ payables: PayableRow[] }>("/payables").then((d) => d.payables.map(mapPayable)),
  createPayable: (input: { description: string; category?: string; amount: number; dueDate?: string; recurring?: boolean; supplierId?: string | null }) =>
    request<{ payable: PayableRow }>("/payables", {
      method: "POST",
      body: JSON.stringify(input),
    }).then((d) => mapPayable(d.payable)),
  updatePayableStatus: (id: string, status: Payable["status"]) =>
    request<{ payable: PayableRow }>(`/payables/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ status }),
    }).then((d) => mapPayable(d.payable)),
  deletePayable: (id: string) =>
    request<{ ok: true }>(`/payables/${id}`, { method: "DELETE" }),
};

// ----- Mapeamento financeiro -----
type ExpenseRow = Omit<Expense, "amount" | "date"> & { amount: string; date: string };
type SangriaRow = Omit<Sangria, "amount" | "date"> & { amount: string; date: string };
interface CommissionRow {
  sellerName: string;
  devicePercent: string;
  accessoryPercent: string;
}
export interface Receivable {
  id: string;
  customerId: string | null;
  saleId: string | null;
  amount: number;
  dueDate: Date | null;
  status: "pendente" | "pago" | "atrasado";
  paidAt: Date | null;
  createdAt: Date;
}
interface ReceivableRow {
  id: string;
  customerId: string | null;
  saleId: string | null;
  amount: string;
  dueDate: string | null;
  status: "pendente" | "pago" | "atrasado";
  paidAt: string | null;
  createdAt: string;
}

function mapExpense(r: ExpenseRow): Expense {
  return { ...r, amount: Number(r.amount), date: new Date(r.date) };
}
function mapSangria(r: SangriaRow): Sangria {
  return { ...r, amount: Number(r.amount), date: new Date(r.date), justification: r.justification ?? "" };
}
function mapCommission(r: CommissionRow): SellerCommissionConfig {
  return {
    seller: r.sellerName,
    devicePercent: Number(r.devicePercent),
    accessoryPercent: Number(r.accessoryPercent),
  };
}
export interface Payable {
  id: string;
  description: string;
  category: string;
  amount: number;
  dueDate: Date | null;
  status: "pendente" | "pago" | "atrasado";
  paidAt: Date | null;
  recurring: boolean;
  supplierId: string | null;
  supplierName: string | null;
  createdAt: Date;
}
interface PayableRow {
  id: string;
  description: string;
  category: string;
  amount: string;
  dueDate: string | null;
  status: "pendente" | "pago" | "atrasado";
  paidAt: string | null;
  recurring: boolean;
  supplierId?: string | null;
  supplierName?: string | null;
  createdAt: string;
}
function mapPayable(r: PayableRow): Payable {
  return {
    ...r,
    supplierId: r.supplierId ?? null,
    supplierName: r.supplierName ?? null,
    amount: Number(r.amount),
    dueDate: r.dueDate ? new Date(r.dueDate) : null,
    paidAt: r.paidAt ? new Date(r.paidAt) : null,
    createdAt: new Date(r.createdAt),
  };
}

function mapReceivable(r: ReceivableRow): Receivable {
  return {
    ...r,
    amount: Number(r.amount),
    dueDate: r.dueDate ? new Date(r.dueDate) : null,
    paidAt: r.paidAt ? new Date(r.paidAt) : null,
    createdAt: new Date(r.createdAt),
  };
}

export interface QuickReply {
  id: string;
  title: string;
  body: string;
  category: string;
  active: boolean;
  createdAt: string;
}
export type QuickReplyInput = { title: string; body: string; category: string; active: boolean };

// ----- IA no atendimento (Fase 5B) -----
export type AiKind = "preco" | "troca" | "os" | "geral";
export interface AiStatus {
  enabled: boolean;
  configured: boolean; // existe a chave GEMINI_API_KEY (variável ou ambiente)
  keySource: "variavel" | "ambiente" | null;
  autoSend: boolean;
  model: string;
  confidenceThreshold: number;
  pendingReviews?: number;
}
export interface AiSettingsView {
  enabled: boolean;
  model: string;
  temperature: number;
  maxOutputTokens: number;
  confidenceThreshold: number;
  autoSend: boolean;
  maxAutoPerHour: number;
  historyMessages: number;
  tone: string;
  guardrails: string[];
}
export interface AiDocumentRow {
  id: string;
  title: string;
  category: string;
  content: string;
  tags: string[];
  active: boolean;
  fileName: string | null;
  tokenEstimate: number;
  createdAt: string;
  updatedAt: string;
}
export interface AiDocumentInput {
  title: string;
  category: string;
  content: string;
  tags: string[];
  active: boolean;
  fileName?: string | null;
}
export interface AiSource {
  docId: string;
  title: string;
}
export interface AiSuggestion {
  eventId: string;
  kind: AiKind;
  reply: string;
  confidence: number;
  needsHuman: boolean;
  reason: string;
  sources: AiSource[];
  usedContext: { stock: number; os: boolean; knowledge: number };
  tokens: number | null;
  latencyMs: number;
  model: string;
  lowConfidence: boolean;
}
export interface AiPlaygroundResult extends Omit<AiSuggestion, "lowConfidence"> {
  prompt: { system: string; contents: { role: string; parts: { text: string }[] }[] };
  question: string;
  decision: { action: "auto" | "review"; reason: string };
}
export interface AiReviewRow {
  id: string;
  eventId: string | null;
  phone: string;
  leadId: string | null;
  leadName: string | null;
  kind: AiKind;
  question: string;
  suggestedReply: string;
  confidence: number | null;
  reason: string;
  sources: AiSource[];
  status: "pendente" | "aprovado" | "editado" | "descartado";
  finalReply: string | null;
  reviewedByName: string | null;
  reviewedAt: string | null;
  sent: boolean;
  sendError: string | null;
  createdAt: string;
}
export interface AiMetrics {
  days: number;
  totals: { questions: number; auto: number; reviewed: number; agent: number; discarded: number; inReview: number; errors: number; pendingReviews: number; tokens: number };
  rates: { auto: number; reviewed: number; discarded: number; errors: number };
  avgConfidence: number | null;
  avgLatencyMs: number | null;
  daily: { date: string; total: number; auto: number; reviewed: number; discarded: number; errors: number }[];
  byKind: { kind: AiKind; total: number }[];
}

export interface KeywordRuleView extends KeywordRule {
  createdAt: string;
  stats: { total: number; replied: number; lastAt: string | null; rate: number };
}
export type KeywordRuleInput = Omit<KeywordRule, "id" | "priority"> & { priority?: number };
export interface KeywordSimulation {
  status: "fire" | "cooldown" | "outside_schedule" | "no_match" | "no_rules";
  wouldSend: boolean;
  action: RuleAction | null;
  rule: { id: string; name: string; category: string; priority: number; action: RuleAction; cooldownMinutes: number } | null;
  matchedKeywords: string[];
  scheduleOk: boolean | null;
  scheduleReason: string | null;
  cooldown: { active: boolean; until: string | null };
  replyText: string | null;
  businessOpen: boolean;
  leadFound: boolean;
  considered: { id: string; name: string; priority: number; matchedKeywords: string[]; scheduleOk: boolean; scheduleReason: string }[];
  message: string;
}
export interface KeywordRuleStats {
  days: number;
  daily: { date: string; total: number; replied: number }[];
  byCategory: { category: string; total: number; replied: number }[];
}
export interface KeywordHit {
  id: string;
  ruleId: string;
  ruleName: string;
  phone: string;
  leadId: string | null;
  inboundText: string;
  matched: string;
  replied: boolean;
  error: string | null;
  reviewId?: string | null; // resposta da IA que foi para a fila de revisão
  createdAt: string;
}

export interface WhatsappInstance {
  webhookPath?: string | null; // caminho do webhook de entrada (só para o dono do número e quem gerencia WhatsApp)
  id: string;
  name: string;
  instanceUrl: string;
  instanceName: string;
  ownerId: string | null;
  ownerName: string;
  active: boolean;
  configured: boolean;
  mine: boolean;
}

export interface Automation {
  id: string;
  key: string;
  enabled: boolean;
  daysAfter: number;
  message: string;
  updatedAt: string;
}

export interface AutomationRunSummary {
  whatsappConfigured: boolean;
  posVenda: { attempted: number; sent: number };
  reativacao: { attempted: number; sent: number };
}

// ----- Mapeamento CRM (datas como string → Date) -----
type LeadRow = Omit<Lead, "createdAt"> & { createdAt: string };
type MessageLogRow = Omit<MessageLog, "sentAt" | "readAt"> & { sentAt: string; readAt?: string | null };

type LeadTaskRow = { id: string; leadId: string; title: string; dueDate: string | null; done: boolean; sourceKey?: string | null; createdAt: string };
function mapLeadTask(r: LeadTaskRow): LeadTask {
  return {
    id: r.id, leadId: r.leadId, title: r.title, done: r.done, sourceKey: r.sourceKey ?? undefined,
    dueDate: r.dueDate ? new Date(r.dueDate) : null,
    createdAt: new Date(r.createdAt),
  };
}

function mapLead(r: LeadRow): Lead {
  return {
    ...r,
    phone: r.phone ?? "",
    modelInterest: r.modelInterest ?? "",
    origin: r.origin ?? "",
    notes: r.notes ?? "",
    ownerId: r.ownerId ?? undefined,
    ownerName: r.ownerName ?? "",
    createdAt: new Date(r.createdAt),
  };
}
function mapMessageLog(r: MessageLogRow): MessageLog {
  return {
    ...r,
    recipientId: r.recipientId ?? "",
    recipientName: r.recipientName ?? "",
    recipientPhone: r.recipientPhone ?? "",
    templateType: r.templateType ?? "",
    message: r.message ?? "",
    sentAt: new Date(r.sentAt),
    direction: r.direction === "in" ? "in" : "out",
    readAt: r.readAt ? new Date(r.readAt) : null,
  };
}

// URL completa do webhook para colar no painel do Uazapi
export function webhookUrl(path: string): string {
  return `${API_URL.replace(/\/$/, "")}${path}`;
}

export interface OrderPhoto {
  id: string;
  type: "antes" | "depois";
  url: string;
  createdAt: string;
}

export interface DevicePhoto {
  id: string;
  url: string;
  createdAt: string;
}

// ----- Orçamentos: banco (numeric/datas como string) → tipos do front -----
interface QuoteRow {
  id: string;
  number: number;
  customerId: string | null;
  customerName: string;
  customerPhone: string;
  sellerId: string | null;
  sellerName: string;
  status: QuoteStatus;
  validUntil: string | null;
  subtotal: string;
  discount: string;
  total: string;
  paymentTerms: string;
  notes: string;
  convertedSaleId: string | null;
  createdAt: string;
  updatedAt: string;
  items?: { id: string; productType: "device" | "accessory"; productId: string | null; name: string; serial: string | null; price: string; quantity: number }[];
}

function mapQuote(r: QuoteRow): Quote {
  const items: QuoteItem[] = (r.items ?? []).map((i) => ({
    id: i.id,
    type: i.productType,
    productId: i.productId ?? undefined,
    name: i.name,
    serial: i.serial ?? undefined,
    price: Number(i.price),
    quantity: i.quantity,
  }));
  return {
    id: r.id,
    number: r.number,
    customerId: r.customerId ?? undefined,
    customerName: r.customerName,
    customerPhone: r.customerPhone,
    sellerId: r.sellerId ?? undefined,
    sellerName: r.sellerName,
    status: r.status,
    validUntil: r.validUntil ? new Date(r.validUntil) : undefined,
    subtotal: Number(r.subtotal),
    discount: Number(r.discount),
    total: Number(r.total),
    paymentTerms: r.paymentTerms,
    notes: r.notes,
    convertedSaleId: r.convertedSaleId ?? undefined,
    createdAt: new Date(r.createdAt),
    updatedAt: new Date(r.updatedAt),
    items,
  };
}

function quoteToWire(q: QuoteInput) {
  return {
    customerId: q.customerId ?? null,
    customerName: q.customerName,
    customerPhone: q.customerPhone,
    sellerName: q.sellerName,
    validUntil: q.validUntil?.toISOString(),
    discount: q.discount,
    paymentTerms: q.paymentTerms,
    notes: q.notes,
    items: q.items.map((i) => ({
      productType: i.type,
      productId: i.productId ?? null,
      name: i.name,
      serial: i.serial ?? null,
      price: i.price,
      quantity: i.quantity,
    })),
  };
}

// Payload enviado ao finalizar uma venda
export interface SalePayload {
  customerId: string;
  sellerName: string;
  subtotal: number;
  tradeInDiscount: number;
  discount: number;
  total: number;
  giftsCost: number;
  requiresInvoice: boolean;
  notes?: string;
  quoteId?: string; // venda gerada a partir de um orçamento
  items: {
    productType: "device" | "accessory";
    productId: string;
    name: string;
    serial?: string;
    price: number;
    quantity: number;
    warrantyDays?: number;
  }[];
  payments: { method: string; amount: number; installments?: number }[];
  tradeIn?: {
    imei: string;
    serial?: string;
    model: string;
    healthDescription: string;
    value: number;
    category?: string;
    capacity?: string;
    color?: string;
    condition?: "Lacrado" | "Seminovo";
    batteryHealth?: number;
  };
}

export interface SaleAttachment {
  id: string;
  filename: string;
  url: string;
  createdAt: string;
}

// Troca de aparelho numa venda já feita
export interface SaleExchangeInput {
  saleItemId: string;
  newDeviceId: string;
  newPrice?: number;
  oldDeviceStatus: "Disponível" | "Em Manutenção";
  reason?: string;
  warrantyDays?: number;
  differencePayment?: { method: string; installments: number };
}

export interface SaleUpdate {
  customerId?: string;
  sellerName?: string;
  discount?: number;
  giftsCost?: number;
  requiresInvoice?: boolean;
  notes?: string;
  paymentMethod?: PaymentMethod;
  installments?: number;
  items?: { id: string; price: number }[];
  total?: number;
  tradeInValue?: number;
  removeItemIds?: string[];
  addItems?: {
    productType: "device" | "accessory";
    productId: string;
    name: string;
    serial?: string;
    price: number;
    quantity: number;
    warrantyDays?: number;
  }[];
  payments?: { method: PaymentMethod; amount: number; installments: number }[];
}

export type { Sale };

// ----- Venda completa (aninhada) → tipo Sale do front -----
interface SaleFullRow {
  id: string;
  saleNumber?: number;
  sellerName: string | null;
  subtotal: string;
  tradeInDiscount: string;
  discount: string;
  total: string;
  giftsCost: string;
  requiresInvoice: boolean;
  notes: string | null;
  origin?: string | null;
  quoteId?: string | null;
  createdAt: string;
  returnedAt: string | null;
  customer: (Omit<Customer, "createdAt"> & { createdAt: string; leadOrigin: string | null }) | null;
  items: { id: string; productType: "device" | "accessory"; productId: string | null; name: string; serial: string | null; price: string; quantity: number; warrantyDays?: number }[];
  payments: { id: string; method: string; amount: string; installments: number | null; auditStatus?: AuditStatus; auditNote?: string; auditedByName?: string; auditedAt?: string | null }[];
  tradeIn: { imei: string | null; serial?: string | null; model: string | null; capacity?: string | null; color?: string | null; healthDescription: string | null; value: string } | null;
  exchanges?: { id: string; oldName: string; oldSerial: string | null; newName: string; newSerial: string | null; oldPrice: string; newPrice: string; difference: string; oldDeviceStatus: string; reason: string; createdAt: string }[];
}

function mapSaleFull(r: SaleFullRow): Sale {
  const customer: Customer = r.customer
    ? mapCustomer(r.customer)
    : { id: "", name: "Cliente", cpf: "", whatsapp: "", birthday: "", leadOrigin: "Instagram", createdAt: new Date() };

  const items: CartItem[] = r.items.map((it) => ({
    id: it.id,
    type: it.productType,
    deviceId: it.productType === "device" ? it.productId ?? undefined : undefined,
    accessoryId: it.productType === "accessory" ? it.productId ?? undefined : undefined,
    name: it.name,
    serial: it.serial ?? undefined,
    price: Number(it.price),
    quantity: it.quantity,
    warrantyDays: it.warrantyDays ?? 0,
  }));

  const payments: PaymentEntry[] = r.payments.map((p) => ({
    id: p.id,
    method: p.method as PaymentMethod,
    amount: Number(p.amount),
    installments: p.installments ?? undefined,
    auditStatus: p.auditStatus ?? "Aguardando",
    auditNote: p.auditNote ?? "",
    auditedByName: p.auditedByName ?? "",
    auditedAt: p.auditedAt ? new Date(p.auditedAt) : undefined,
  }));

  return {
    id: r.id,
    saleNumber: r.saleNumber,
    customer,
    items,
    payments,
    tradeIn: r.tradeIn
      ? {
          imei: r.tradeIn.imei ?? "",
          serial: r.tradeIn.serial ?? "",
          model: r.tradeIn.model ?? "",
          capacity: r.tradeIn.capacity ?? "",
          color: r.tradeIn.color ?? "",
          healthDescription: r.tradeIn.healthDescription ?? "",
          value: Number(r.tradeIn.value),
        }
      : undefined,
    seller: (r.sellerName ?? "") as Seller,
    subtotal: Number(r.subtotal),
    tradeInDiscount: Number(r.tradeInDiscount),
    discount: Number(r.discount),
    total: Number(r.total),
    giftsCost: Number(r.giftsCost),
    requiresInvoice: r.requiresInvoice,
    notes: r.notes ?? "",
    origin: r.origin === "Orçamento" ? "Orçamento" : "Balcão",
    quoteId: r.quoteId ?? undefined,
    createdAt: new Date(r.createdAt),
    returnedAt: r.returnedAt ? new Date(r.returnedAt) : undefined,
    exchanges: (r.exchanges ?? []).map((e) => ({
      id: e.id,
      oldName: e.oldName,
      oldSerial: e.oldSerial ?? undefined,
      newName: e.newName,
      newSerial: e.newSerial ?? undefined,
      oldPrice: Number(e.oldPrice),
      newPrice: Number(e.newPrice),
      difference: Number(e.difference),
      oldDeviceStatus: e.oldDeviceStatus,
      reason: e.reason,
      createdAt: new Date(e.createdAt),
    })),
  };
}

// ----- Notificações -----
export interface NotificationCounts {
  osReady: number;
  tasksDue: number;
  quotesToday: number;
  lowStock: number;
  staleDevices: number;
  taskReminders: number; // lembretes de tarefa entregues NESTA consulta (uma vez só)
  newMessages: number; // mensagens de WhatsApp recebidas que ninguém abriu ainda
  aiReviews: number; // respostas da IA aguardando revisão (Fase 5B)
}

export interface TaskReminderNotice {
  id: string;
  title: string;
  dayLabel: string;
}

export interface NotificationsSummary {
  counts: Partial<NotificationCounts>;
  reminders?: TaskReminderNotice[];
}

// ----- Conferência financeira -----
interface ReconciliationRowWire extends Omit<ReconciliationRow, "createdAt" | "auditedAt"> {
  createdAt: string;
  auditedAt: string | null;
}
function mapReconciliationRow(r: ReconciliationRowWire): ReconciliationRow {
  return { ...r, createdAt: new Date(r.createdAt), auditedAt: r.auditedAt ? new Date(r.auditedAt) : null };
}

// ----- Planejamento -----
type PlanningTaskWire = Omit<PlanningTask, "doneAt" | "remindAt" | "remindedAt" | "whatsappAt" | "createdAt"> & {
  doneAt: string | null;
  remindAt: string | null;
  remindedAt: string | null;
  whatsappAt: string | null;
  createdAt: string;
};
export interface PlanningTaskInput {
  weekStart: string;
  weekday: number;
  title: string;
  description?: string;
  assigneeId?: string | null;
  remindAt?: string | null; // ISO
  reminderMessage?: string;
}
export interface WhatsappOutcome {
  status: "sent" | "failed" | "no_phone" | "no_instance";
  error: string | null;
}
const optDate = (v: string | null) => (v ? new Date(v) : null);
function mapPlanningTask(t: PlanningTaskWire): PlanningTask {
  return { ...t, doneAt: optDate(t.doneAt), remindAt: optDate(t.remindAt), remindedAt: optDate(t.remindedAt), whatsappAt: optDate(t.whatsappAt), createdAt: new Date(t.createdAt) };
}

// ----- Fornecedores -----
export interface Supplier {
  id: string;
  name: string;
  document: string;
  phone: string;
  email: string;
  address: string;
  notes: string;
  active: boolean;
  createdAt: string;
  deviceCount?: number;
  payableCount?: number;
}
export interface SupplierInput {
  name: string;
  document?: string;
  phone?: string;
  email?: string;
  address?: string;
  notes?: string;
  active?: boolean;
}
export interface SupplierDetailRaw {
  supplier: Supplier;
  devices: Array<{
    id: string; model: string; capacity: string; color: string; condition: string; status: string;
    serialImei: string | null; entryDate: string | null; createdAt: string; cost?: string;
  }>;
  payables: Array<{ id: string; description: string; category: string; amount: string; dueDate: string | null; status: string }>;
  deviceCount: number;
  totalPurchased?: number; // só quem pode ver custo
  payablesOpen?: number; // só quem gerencia o financeiro
}

// ----- Auditoria -----
export interface AuditLogRow {
  id: string;
  userId: string | null;
  userName: string;
  action: string;
  entity: string;
  entityId: string | null;
  description: string;
  details: Record<string, unknown> | null;
  createdAt: string;
}
export interface AuditFilters {
  from?: string;
  to?: string;
  userId?: string;
  action?: string;
  entity?: string;
  q?: string;
  limit?: number;
  offset?: number;
}
function auditQuery(f: AuditFilters): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (v !== undefined && v !== "" && v !== null) qs.set(k, String(v));
  return qs.toString();
}

// ----- Variáveis customizadas -----
export interface CustomVarRow {
  name: string;
  masked: string;
  createdAt: string;
  updatedAt: string;
}
