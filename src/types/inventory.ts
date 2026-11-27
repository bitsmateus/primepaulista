export type DeviceCondition = "Lacrado" | "Seminovo";
export type DeviceStatus = "Disponível" | "Vendido" | "Em Manutenção" | "Reservado";

export type DeviceCategory = "iPhone" | "iPad" | "Apple Watch" | "Mac" | "AirPods" | "Outro";

export interface Device {
  id: string;
  category: string;
  brand: string; // Apple, Samsung, Xiaomi…
  location: string; // Estoque, Vitrine 1, Vitrine 2, Assistência…
  model: string;
  capacity: string;
  color: string;
  condition: DeviceCondition;
  batteryHealth: number;
  supplier: string; // nome exibido
  supplierId?: string | null; // fornecedor cadastrado (Fornecedores)
  cost: number;
  salePrice?: number;
  serialImei: string; // IMEI 1
  imei2?: string; // IMEI 2 (dual SIM)
  serial?: string; // número de série
  internalSerial: string;
  status: DeviceStatus;
  entryDate?: Date; // data de entrada no estoque (compra no fornecedor)
  notes?: string; // observações (peça trocada, avarias, etc.)
  checkedAt?: Date; // última conferência física (balanço de estoque)
  createdAt: Date;
}

export type AccessoryCategory = "Capas" | "Películas" | "Cabos e Fontes";
export type AccessorySubcategory =
  | "Silicone" | "Couro" | "MagSafe" | "Space Z"
  | "3D" | "Cerâmica" | "Privacidade" | "Fosca"
  | "Cabo Lightning" | "Cabo USB-C" | "Fonte 20W" | "Fonte 35W";

export interface Accessory {
  id: string;
  name: string;
  category: AccessoryCategory;
  subcategory: AccessorySubcategory;
  compatibleModel: string;
  quantity: number;
  minQuantity: number;
  cost: number;
  price?: number;
  barcode: string;
  createdAt: Date;
}

// PDV Types
export type LeadOrigin = "Instagram" | "Indicação" | "Tráfego Pago";
export type PaymentMethod =
  | "PIX"
  | "Dinheiro"
  | "Cartão de Crédito"
  | "Cartão de Débito"
  | "Mercado Pago / Link de Pagamento"
  | "Outro / Verificação Externa";

// De onde veio a venda
export type SaleOrigin = "Balcão" | "Orçamento";
export type Seller = string; // back armazena seller_name livre; vendedores reais: Gabriel/Matheus/Tassio

export interface Customer {
  id: string;
  name: string;
  cpf: string;
  whatsapp: string;
  birthday: string;
  leadOrigin: LeadOrigin;
  notes?: string; // observações / descrição do cliente
  createdAt: Date;
}

export interface CartItem {
  id: string;
  type: "device" | "accessory";
  deviceId?: string;
  accessoryId?: string;
  name: string;
  serial?: string;
  price: number;
  quantity: number;
  warrantyDays?: number; // garantia do aparelho (Lacrado 365 / Seminovo 90)
}

export interface PaymentEntry {
  id: string;
  method: PaymentMethod;
  amount: number;
  installments?: number;
  // Conferência financeira (vem do servidor; observação/conferente só para quem confere)
  auditStatus?: "Aguardando" | "Conferido" | "Divergente";
  auditNote?: string;
  auditedByName?: string;
  auditedAt?: Date;
}

export interface TradeIn {
  imei: string;
  serial?: string; // número de série do aparelho recebido (distinto do IMEI)
  model: string;
  healthDescription: string;
  value: number;
  // Dados completos do aparelho (entra no estoque como novo dispositivo)
  category?: string;
  capacity?: string;
  color?: string;
  condition?: DeviceCondition;
  batteryHealth?: number;
}

// Troca de aparelho registrada numa venda já feita (o item passou a ser o aparelho novo)
export interface SaleExchange {
  id: string;
  oldName: string;
  oldSerial?: string;
  newName: string;
  newSerial?: string;
  oldPrice: number;
  newPrice: number;
  difference: number;
  oldDeviceStatus: string;
  reason: string;
  createdAt: Date;
}

export interface Sale {
  id: string;
  saleNumber?: number; // contador sequencial da venda, exibido como "Nº 001"
  customer: Customer;
  items: CartItem[];
  payments: PaymentEntry[];
  tradeIn?: TradeIn;
  seller: Seller;
  subtotal: number;
  tradeInDiscount: number;
  discount: number;
  total: number;
  giftsCost: number; // custo dos brindes incluídos na venda
  requiresInvoice: boolean; // cliente exigiu emissão de nota fiscal (custo de 0,7% s/ o aparelho)
  notes?: string; // descrição / observação da venda
  origin?: SaleOrigin; // Balcão (PDV direto) ou Orçamento (convertida)
  quoteId?: string; // orçamento de origem, quando houver
  createdAt: Date;
  returnedAt?: Date; // preenchido se a venda foi devolvida/estornada
  exchanges?: SaleExchange[]; // trocas de aparelho feitas depois da venda
}
