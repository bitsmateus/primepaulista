import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { CheckCircle2, Printer } from "lucide-react";
import { Sale, Device, PaymentMethod } from "@/types/inventory";
import { SaleExchangeInput } from "@/lib/api";
import { saleNumberLabel } from "@/lib/sales";
import { PAYMENT_METHODS, allowsInstallments } from "@/lib/payments";
import { deviceSellPrice } from "@/lib/pdv";
import { warrantyDaysForCondition } from "@/lib/warranty";
import { formatCapacity } from "@/lib/utils";
import { rankBySearch } from "@/lib/search";
import { printReceipt } from "@/utils/receiptGenerator";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

const fmt = (v: number) => v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const deviceLabel = (d: Device) => `${d.model} ${formatCapacity(d.capacity)} ${d.color}`.trim();

interface Props {
  // venda atual (sempre a versão mais recente da lista, para imprimir o recibo já atualizado)
  sale: Sale | null;
  devices: Device[];
  onClose: () => void;
  onConfirm: (saleId: string, input: SaleExchangeInput) => Promise<unknown>;
}

// Troca de aparelho numa venda já feita: o cliente leva outro aparelho, a venda continua
// com a data e os pagamentos originais e o recibo novo sai com os dados do aparelho novo.
export function ExchangeDeviceDialog({ sale, devices, onClose, onConfirm }: Props) {
  const deviceItems = useMemo(() => sale?.items.filter((i) => i.type === "device") ?? [], [sale]);
  const [itemId, setItemId] = useState("");
  const [query, setQuery] = useState("");
  const [newDevice, setNewDevice] = useState<Device | null>(null);
  const [price, setPrice] = useState("");
  const [oldStatus, setOldStatus] = useState<"Em Manutenção" | "Disponível">("Em Manutenção");
  const [method, setMethod] = useState<PaymentMethod>("PIX");
  const [installments, setInstallments] = useState("1");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);

  const saleId = sale?.id;
  // reinicia o formulário a cada venda aberta
  useEffect(() => {
    if (!saleId) return;
    setItemId(deviceItems[0]?.id ?? "");
    setQuery("");
    setNewDevice(null);
    setPrice(deviceItems[0] ? String(deviceItems[0].price) : "");
    setOldStatus("Em Manutenção");
    setMethod("PIX");
    setInstallments("1");
    setReason("");
    setDone(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saleId]);

  const item = deviceItems.find((i) => i.id === itemId);
  const oldDevice = item ? devices.find((d) => d.id === item.deviceId) : undefined;
  const q = query.trim();
  const results =
    q.length >= 2
      ? rankBySearch(
          devices.filter((d) => d.status === "Disponível"),
          q,
          (d) => `${deviceLabel(d)} ${d.serialImei} ${d.imei2 ?? ""} ${d.serial ?? ""} ${d.internalSerial ?? ""}`
        ).slice(0, 8)
      : [];

  const newPrice = price.trim() !== "" && Number.isFinite(Number(price)) ? Number(price) : item?.price ?? 0;
  const difference = item ? Math.round((newPrice - item.price) * item.quantity * 100) / 100 : 0;

  const confirm = async () => {
    if (!sale || !item) return toast.error("Escolha o aparelho que está sendo trocado.");
    if (!newDevice) return toast.error("Escolha o aparelho novo.");
    if (difference < 0) return toast.error("O valor do aparelho novo não pode ser menor que o do original. Para devolver dinheiro, use a devolução.");
    setSaving(true);
    try {
      await onConfirm(sale.id, {
        saleItemId: item.id,
        newDeviceId: newDevice.id,
        newPrice,
        oldDeviceStatus: oldStatus,
        reason: reason.trim(),
        warrantyDays: warrantyDaysForCondition(newDevice.condition),
        differencePayment:
          difference > 0 ? { method, installments: allowsInstallments(method) ? Number(installments) || 1 : 1 } : undefined,
      });
      toast.success("Troca registrada. O recibo já sai com o aparelho novo.");
      setDone(true);
    } catch {
      // o hook já mostra o erro
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={!!sale} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-md overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Trocar aparelho {sale && <span className="text-muted-foreground">— {saleNumberLabel(sale.saleNumber)}</span>}</DialogTitle>
          <DialogDescription>
            A venda continua com a data da compra original ({sale ? new Date(sale.createdAt).toLocaleDateString("pt-BR") : ""}) e com as mesmas formas de pagamento. Só o aparelho muda.
          </DialogDescription>
        </DialogHeader>

        {sale && done ? (
          <div className="space-y-4 text-sm">
            <div className="flex items-start gap-2 rounded-lg border border-success/40 bg-success/10 p-3">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" />
              <p>
                Troca registrada para <strong>{sale.customer?.name}</strong>. Imprima o recibo novo para entregar ao cliente.
              </p>
            </div>
            <Button className="w-full gap-2" onClick={() => printReceipt(sale, devices)}>
              <Printer className="h-4 w-4" /> Imprimir novo recibo
            </Button>
            <Button variant="outline" className="w-full" onClick={onClose}>Fechar</Button>
          </div>
        ) : sale ? (
          <div className="space-y-4 text-sm">
            <div className="space-y-1">
              <Label>Aparelho que o cliente está devolvendo</Label>
              {deviceItems.length > 1 ? (
                <Select
                  value={itemId}
                  onValueChange={(v) => {
                    setItemId(v);
                    const it = deviceItems.find((i) => i.id === v);
                    if (it) setPrice(String(it.price));
                  }}
                >
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {deviceItems.map((i) => <SelectItem key={i.id} value={i.id}>{i.name}</SelectItem>)}
                  </SelectContent>
                </Select>
              ) : (
                <p className="rounded-md border bg-muted/40 px-3 py-2">{item?.name ?? "Esta venda não tem aparelho."}</p>
              )}
              {item && (
                <p className="text-xs text-muted-foreground">
                  {oldDevice?.serial || oldDevice?.serialImei || item.serial ? `Serial/IMEI: ${oldDevice?.serial || oldDevice?.serialImei || item.serial} · ` : ""}
                  Vendido por {fmt(item.price)}
                </p>
              )}
            </div>

            <div className="space-y-1">
              <Label>O aparelho devolvido vai para</Label>
              <Select value={oldStatus} onValueChange={(v) => setOldStatus(v as typeof oldStatus)}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="Em Manutenção">Em manutenção (com defeito)</SelectItem>
                  <SelectItem value="Disponível">Disponível para venda</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1">
              <Label>Aparelho novo (que o cliente vai levar)</Label>
              {newDevice ? (
                <div className="flex items-center justify-between gap-2 rounded-md border px-3 py-2">
                  <div className="min-w-0">
                    <p className="truncate font-medium">{deviceLabel(newDevice)}</p>
                    <p className="text-xs text-muted-foreground">
                      {newDevice.condition} · {newDevice.serial || newDevice.serialImei || newDevice.internalSerial || "sem serial"}
                    </p>
                  </div>
                  <Button variant="ghost" size="sm" onClick={() => setNewDevice(null)}>Trocar</Button>
                </div>
              ) : (
                <div className="relative">
                  <Input
                    placeholder="Buscar por modelo, serial ou IMEI..."
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    autoFocus
                  />
                  {results.length > 0 && (
                    <div className="absolute left-0 right-0 top-full z-50 mt-1 max-h-56 overflow-y-auto rounded-lg border bg-popover shadow-lg">
                      {results.map((d) => (
                        <button
                          key={d.id}
                          type="button"
                          className="flex w-full items-center justify-between px-3 py-2 text-left text-sm hover:bg-muted"
                          onClick={() => { setNewDevice(d); setQuery(""); }}
                        >
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-medium">{deviceLabel(d)}</span>
                            <span className="block text-xs text-muted-foreground">{d.condition} · {d.serial || d.serialImei || d.internalSerial || "sem serial"}</span>
                          </span>
                          <span className="ml-2 whitespace-nowrap text-xs text-muted-foreground">{fmt(deviceSellPrice(d))}</span>
                        </button>
                      ))}
                    </div>
                  )}
                  {q.length >= 2 && results.length === 0 && (
                    <p className="mt-1 text-xs text-muted-foreground">Nenhum aparelho disponível encontrado.</p>
                  )}
                </div>
              )}
            </div>

            <div className="space-y-1">
              <Label>Valor do aparelho novo no recibo (R$)</Label>
              <Input type="number" min={0} value={price} onChange={(e) => setPrice(e.target.value)} />
              <p className="text-xs text-muted-foreground">
                Por padrão fica o mesmo valor da compra original.
                {newDevice && <> Preço de tabela do novo: {fmt(deviceSellPrice(newDevice))}.</>}
              </p>
            </div>

            {difference > 0 && (
              <div className="space-y-2 rounded-lg border p-3">
                <p className="font-medium">Cliente paga a diferença de {fmt(difference)}</p>
                <div className="flex flex-wrap gap-2">
                  <Select value={method} onValueChange={(v) => setMethod(v as PaymentMethod)}>
                    <SelectTrigger className="h-9 w-48"><SelectValue /></SelectTrigger>
                    <SelectContent>{PAYMENT_METHODS.map((m) => <SelectItem key={m} value={m}>{m}</SelectItem>)}</SelectContent>
                  </Select>
                  {allowsInstallments(method) && (
                    <Input type="number" min={1} className="h-9 w-20" title="Parcelas" value={installments} onChange={(e) => setInstallments(e.target.value)} />
                  )}
                </div>
                <p className="text-xs text-muted-foreground">Entra como mais uma forma de pagamento da venda. As formas originais continuam iguais.</p>
              </div>
            )}
            {difference < 0 && (
              <p className="text-xs text-destructive">O valor não pode ser menor que o do aparelho original ({item && fmt(item.price)}).</p>
            )}

            <div className="space-y-1">
              <Label>Motivo da troca (opcional)</Label>
              <Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ex.: defeito na tela, garantia" />
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <Button variant="outline" onClick={onClose}>Cancelar</Button>
              <Button onClick={confirm} disabled={saving || !item || !newDevice || difference < 0}>
                {saving ? "Registrando..." : "Confirmar troca"}
              </Button>
            </div>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
