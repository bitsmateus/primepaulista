import type { FastifyInstance } from "fastify";
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/index";
import {
  sales,
  saleItems,
  payments,
  tradeIns,
  saleReturns,
  saleExchanges,
  devices,
  accessories,
  stockMovements,
  customers,
  quotes,
  paymentMethodEnum,
} from "../db/schema/index";
import { authenticate, currentRole, requireCapability, type JwtUser } from "../plugins/auth";
import { can } from "../lib/permissions";
import { brl, logAudit } from "../services/audit";
import { STAGE, advanceLeadStage } from "../services/leadFunnel";

// Métodos de pagamento aceitos = valores do enum do banco (uma única fonte)
const paymentMethod = z.enum(paymentMethodEnum.enumValues);

const saleInput = z.object({
  customerId: z.string().uuid(),
  quoteId: z.string().uuid().optional(), // venda gerada a partir de um orçamento
  sellerName: z.string().optional().default(""),
  subtotal: z.coerce.number().min(0),
  tradeInDiscount: z.coerce.number().min(0).default(0),
  discount: z.coerce.number().default(0),
  total: z.coerce.number().min(0),
  giftsCost: z.coerce.number().min(0).default(0),
  requiresInvoice: z.coerce.boolean().default(false),
  notes: z.string().max(2000).optional().default(""),
  items: z
    .array(
      z.object({
        productType: z.enum(["device", "accessory"]),
        productId: z.string().uuid(),
        name: z.string(),
        serial: z.string().optional(),
        price: z.coerce.number().min(0),
        quantity: z.coerce.number().int().min(1),
        warrantyDays: z.coerce.number().int().min(0).optional().default(0),
      })
    )
    .min(1),
  payments: z
    .array(
      z.object({
        method: paymentMethod,
        amount: z.coerce.number().min(0),
        installments: z.coerce.number().int().min(1).optional(),
      })
    )
    .min(1),
  tradeIn: z
    .object({
      imei: z.string().max(60).optional().default(""),
      serial: z.string().max(60).optional().default(""),
      model: z.string().max(100),
      healthDescription: z.string().max(300).optional().default(""),
      value: z.coerce.number().min(0),
      category: z.string().max(50).optional().default("iPhone"),
      capacity: z.string().max(50).optional().default(""),
      color: z.string().max(60).optional().default(""),
      condition: z.enum(["Lacrado", "Seminovo"]).optional().default("Seminovo"),
      batteryHealth: z.coerce.number().int().min(0).max(100).optional().default(100),
    })
    .optional(),
});

export async function saleRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authenticate);

  // GET /sales — lista vendas (resumo)
  app.get("/sales", { preHandler: requireCapability("viewSalesData") }, async () => {
    const rows = await db.select().from(sales).orderBy(desc(sales.createdAt));
    return { sales: rows };
  });

  // GET /sales/full — vendas com itens, pagamentos, troca e cliente aninhados (para BI)
  app.get("/sales/full", { preHandler: requireCapability("viewSalesData") }, async (req) => {
    const seesAuditNote = can(currentRole(req), "reconcile");
    const saleRows = await db.select().from(sales).orderBy(desc(sales.createdAt));
    if (saleRows.length === 0) return { sales: [] };

    const ids = saleRows.map((s) => s.id);
    const custIds = [...new Set(saleRows.map((s) => s.customerId).filter(Boolean))] as string[];

    const [items, pays, trades, exchanges, custs] = await Promise.all([
      db.select().from(saleItems).where(inArray(saleItems.saleId, ids)),
      db.select().from(payments).where(inArray(payments.saleId, ids)),
      db.select().from(tradeIns).where(inArray(tradeIns.saleId, ids)),
      db.select().from(saleExchanges).where(inArray(saleExchanges.saleId, ids)).orderBy(saleExchanges.createdAt),
      custIds.length
        ? db.select().from(customers).where(inArray(customers.id, custIds))
        : Promise.resolve([]),
    ]);

    const byId = <T extends { saleId: string }>(arr: T[]) => {
      const map: Record<string, T[]> = {};
      for (const r of arr) (map[r.saleId] ??= []).push(r);
      return map;
    };
    const itemsBySale = byId(items);
    const paysBySale = byId(pays);
    const tradeBySale = byId(trades);
    const exchangesBySale = byId(exchanges);
    const custById = Object.fromEntries(custs.map((c) => [c.id, c]));

    const result = saleRows.map((s) => ({
      ...s,
      customer: s.customerId ? custById[s.customerId] ?? null : null,
      items: itemsBySale[s.id] ?? [],
      // observação/quem conferiu só para quem faz a conferência (o status todos veem)
      payments: (paysBySale[s.id] ?? []).map((p) =>
        seesAuditNote ? p : { ...p, auditNote: "", auditedBy: null, auditedByName: "" }
      ),
      tradeIn: tradeBySale[s.id]?.[0] ?? null,
      exchanges: exchangesBySale[s.id] ?? [],
    }));

    return { sales: result };
  });

  // POST /sales — finaliza a venda de forma transacional
  app.post("/sales", { preHandler: requireCapability("sell") }, async (req, reply) => {
    const parsed = saleInput.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Dados inválidos", details: parsed.error.flatten().fieldErrors });
    }
    const s = parsed.data;
    const sellerId = (req.user as JwtUser).sub;

    // Recalcula os totais no servidor (não confia nos valores do cliente)
    const subtotal = s.items.reduce((sum, it) => sum + it.price * it.quantity, 0);
    const total = Math.max(0, subtotal - s.tradeInDiscount - s.discount);

    try {
      const { id: saleId, saleNumber } = await db.transaction(async (tx) => {
        // 0) Trava e valida disponibilidade/estoque (evita venda dupla / estoque negativo)
        for (const it of s.items) {
          if (it.productType === "device") {
            const [dev] = await tx
              .select({ status: devices.status })
              .from(devices)
              .where(eq(devices.id, it.productId))
              .for("update")
              .limit(1);
            if (!dev) throw saleError(`Aparelho não encontrado: ${it.name}`);
            if (dev.status === "Vendido")
              throw saleError(`O aparelho "${it.name}" já foi vendido.`);
          } else {
            const [acc] = await tx
              .select({ quantity: accessories.quantity })
              .from(accessories)
              .where(eq(accessories.id, it.productId))
              .for("update")
              .limit(1);
            if (!acc) throw saleError(`Acessório não encontrado: ${it.name}`);
            if (acc.quantity < it.quantity)
              throw saleError(
                `Estoque insuficiente de "${it.name}" (disponível: ${acc.quantity}).`
              );
          }
        }

        // 0b) Orçamento de origem: trava e confere que ainda não virou venda
        if (s.quoteId) {
          const [q] = await tx
            .select({ status: quotes.status, number: quotes.number })
            .from(quotes)
            .where(eq(quotes.id, s.quoteId))
            .for("update")
            .limit(1);
          if (!q) throw saleError("Orçamento de origem não encontrado.");
          if (q.status === "Convertido")
            throw saleError(`O orçamento nº ${q.number} já foi convertido em venda.`);
        }

        // 1) Cabeçalho da venda
        const [sale] = await tx
          .insert(sales)
          .values({
            customerId: s.customerId,
            sellerId,
            sellerName: s.sellerName,
            subtotal: String(subtotal),
            tradeInDiscount: String(s.tradeInDiscount),
            discount: String(s.discount),
            total: String(total),
            giftsCost: String(s.giftsCost),
            requiresInvoice: s.requiresInvoice,
            notes: s.notes,
            origin: s.quoteId ? "Orçamento" : "Balcão",
            quoteId: s.quoteId ?? null,
          })
          .returning({ id: sales.id, saleNumber: sales.saleNumber });

        if (s.quoteId) {
          await tx
            .update(quotes)
            .set({ status: "Convertido", convertedSaleId: sale.id, updatedAt: new Date() })
            .where(eq(quotes.id, s.quoteId));
        }

        // 2) Itens
        await tx.insert(saleItems).values(
          s.items.map((it) => ({
            saleId: sale.id,
            productType: it.productType,
            productId: it.productId,
            name: it.name,
            serial: it.serial ?? null,
            price: String(it.price),
            quantity: it.quantity,
            warrantyDays: it.warrantyDays ?? 0,
          }))
        );

        // 3) Pagamentos
        await tx.insert(payments).values(
          s.payments.map((p) => ({
            saleId: sale.id,
            method: p.method,
            amount: String(p.amount),
            installments: p.installments ?? 1,
          }))
        );

        // 4) Aparelho de troca (opcional) — registra a troca e entra no estoque
        if (s.tradeIn) {
          await tx.insert(tradeIns).values({
            saleId: sale.id,
            imei: s.tradeIn.imei,
            serial: s.tradeIn.serial || null,
            model: s.tradeIn.model,
            capacity: s.tradeIn.capacity || null,
            color: s.tradeIn.color || null,
            healthDescription: s.tradeIn.healthDescription,
            value: String(s.tradeIn.value),
          });
          // Cria o aparelho de troca como novo dispositivo disponível
          const [tradeDevice] = await tx
            .insert(devices)
            .values({
              category: s.tradeIn.category,
              model: s.tradeIn.model,
              capacity: s.tradeIn.capacity,
              color: s.tradeIn.color,
              condition: s.tradeIn.condition,
              batteryHealth: s.tradeIn.batteryHealth,
              cost: String(s.tradeIn.value),
              serialImei: s.tradeIn.imei,
              serial: s.tradeIn.serial || null,
              supplier: "Troca (PDV)",
              status: "Disponível",
            })
            .returning({ id: devices.id });
          await tx.insert(stockMovements).values({
            productType: "device",
            productId: tradeDevice.id,
            movementType: "entrada",
            quantity: 1,
            reason: "Aparelho de troca",
            userId: sellerId,
          });
        }

        // 5) Baixa de estoque + histórico de movimentação
        for (const it of s.items) {
          if (it.productType === "device") {
            await tx
              .update(devices)
              .set({ status: "Vendido" })
              .where(eq(devices.id, it.productId));
          } else {
            const [acc] = await tx
              .select({ quantity: accessories.quantity })
              .from(accessories)
              .where(eq(accessories.id, it.productId))
              .limit(1);
            if (acc) {
              await tx
                .update(accessories)
                .set({ quantity: Math.max(0, acc.quantity - it.quantity) })
                .where(eq(accessories.id, it.productId));
            }
          }
          await tx.insert(stockMovements).values({
            productType: it.productType,
            productId: it.productId,
            movementType: "saida",
            quantity: it.quantity,
            reason: "Venda",
            userId: sellerId,
          });
        }

        return { id: sale.id, saleNumber: sale.saleNumber };
      });

      const [cust] = await db.select({ name: customers.name, whatsapp: customers.whatsapp }).from(customers).where(eq(customers.id, s.customerId)).limit(1);
      // CRM: se o cliente é um lead (mesmo telefone), ele vai para "Venda Concluída" (só se a etapa existir)
      await advanceLeadStage(cust?.whatsapp, STAGE.saleDone);
      await logAudit(req, {
        action: "sale.create",
        entity: "sale",
        entityId: saleId,
        description: `Registrou a venda de ${brl(total)} para ${cust?.name ?? "cliente"}`,
        details: { total, discount: s.discount, items: s.items.length, seller: s.sellerName || null },
      });
      return reply.code(201).send({ saleId, saleNumber });
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode;
      if (code === 409) {
        return reply.code(409).send({ error: (err as Error).message });
      }
      app.log.error(err);
      return reply.code(500).send({ error: "Falha ao registrar a venda" });
    }
  });

  // PATCH /sales/:id — edita dados da venda (sem mexer no estoque). Somente admin.
  app.patch("/sales/:id", { preHandler: requireCapability("editSales") }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const p = z
      .object({
        customerId: z.string().uuid().optional(),
        sellerName: z.string().max(120).optional(),
        discount: z.coerce.number().optional(),
        giftsCost: z.coerce.number().min(0).optional(),
        requiresInvoice: z.coerce.boolean().optional(),
        notes: z.string().max(2000).optional(),
        paymentMethod: paymentMethod.optional(),
        installments: z.coerce.number().int().min(1).optional(),
        items: z.array(z.object({ id: z.string().uuid(), price: z.coerce.number() })).optional(),
        // itens retirados da venda (voltam ao estoque)
        removeItemIds: z.array(z.string().uuid()).optional(),
        // valor final manual (não mexe no desconto)
        total: z.coerce.number().min(0).optional(),
        // itens novos acrescentados à venda já fechada (dão baixa no estoque)
        addItems: z
          .array(
            z.object({
              productType: z.enum(["device", "accessory"]),
              productId: z.string().uuid(),
              name: z.string(),
              serial: z.string().optional(),
              price: z.coerce.number().min(0),
              quantity: z.coerce.number().int().min(1),
              warrantyDays: z.coerce.number().int().min(0).optional().default(0),
            })
          )
          .optional(),
        // valor do aparelho de troca (entrada)
        tradeInValue: z.coerce.number().min(0).optional(),
        // várias formas de pagamento (ex.: parte no Pix, parte no cartão)
        payments: z
          .array(z.object({ method: paymentMethod, amount: z.coerce.number().min(0), installments: z.coerce.number().int().min(1).default(1) }))
          .min(1)
          .optional(),
      })
      .safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: "Dados inválidos" });

    try {
      let audit: { desc: string; details: Record<string, unknown> } | null = null;
      await db.transaction(async (tx) => {
        const [sale] = await tx.select().from(sales).where(eq(sales.id, id)).for("update").limit(1);
        if (!sale) throw saleError("Venda não encontrada.", 404);
        if (sale.returnedAt) throw saleError("Venda devolvida não pode ser editada.");
        const [cust] = await tx.select({ name: customers.name }).from(customers).where(eq(customers.id, sale.customerId ?? id)).limit(1);
        const changes: Record<string, unknown> = {};
        if (p.data.customerId !== undefined && p.data.customerId !== sale.customerId) changes.cliente = { de: sale.customerId, para: p.data.customerId };
        if (p.data.sellerName !== undefined && p.data.sellerName !== sale.sellerName) changes.vendedor = { de: sale.sellerName, para: p.data.sellerName };
        if (p.data.discount !== undefined && p.data.discount !== Number(sale.discount)) changes.desconto = { de: Number(sale.discount), para: p.data.discount };
        if (p.data.giftsCost !== undefined && p.data.giftsCost !== Number(sale.giftsCost)) changes.custoBrindes = { de: Number(sale.giftsCost), para: p.data.giftsCost };
        if (p.data.requiresInvoice !== undefined && p.data.requiresInvoice !== sale.requiresInvoice) changes.nota = { de: sale.requiresInvoice, para: p.data.requiresInvoice };
        if (p.data.notes !== undefined && p.data.notes !== (sale.notes ?? "")) changes.observacao = true;
        if (p.data.paymentMethod) changes.formaPagamento = p.data.paymentMethod;
        if (p.data.payments) changes.pagamentos = p.data.payments;
        if (p.data.total !== undefined && p.data.total !== Number(sale.total)) changes.valorFinal = { de: Number(sale.total), para: p.data.total };
        audit = { desc: `Editou a venda de ${brl(sale.total)} de ${cust?.name ?? "cliente"} (${Object.keys(changes).join(", ") || "sem mudanças"})`, details: changes };

        const update: Record<string, unknown> = {};
        if (p.data.customerId !== undefined) update.customerId = p.data.customerId;
        if (p.data.sellerName !== undefined) update.sellerName = p.data.sellerName;
        if (p.data.notes !== undefined) update.notes = p.data.notes;
        if (p.data.giftsCost !== undefined) update.giftsCost = String(p.data.giftsCost);
        if (p.data.requiresInvoice !== undefined) update.requiresInvoice = p.data.requiresInvoice;

        let subtotal = Number(sale.subtotal);
        let itemsChanged = false;

        // Itens removidos: devolvem ao estoque e saem do subtotal
        if (p.data.removeItemIds?.length) {
          const sellerId = (req.user as JwtUser).sub;
          const all = await tx.select().from(saleItems).where(eq(saleItems.saleId, id));
          const toRemove = all.filter((r) => p.data.removeItemIds!.includes(r.id));
          if (toRemove.length !== new Set(p.data.removeItemIds).size) throw saleError("Item não pertence a esta venda.");
          if (toRemove.length >= all.length && !p.data.addItems?.length) throw saleError("A venda precisa ter ao menos um item. Para cancelar tudo, use a devolução.");
          for (const it of toRemove) {
            if (it.productId) {
              if (it.productType === "device") {
                await tx.update(devices).set({ status: "Disponível" }).where(and(eq(devices.id, it.productId), eq(devices.status, "Vendido")));
              } else {
                const [acc] = await tx.select({ quantity: accessories.quantity }).from(accessories).where(eq(accessories.id, it.productId)).for("update").limit(1);
                if (acc) await tx.update(accessories).set({ quantity: acc.quantity + it.quantity }).where(eq(accessories.id, it.productId));
              }
              await tx.insert(stockMovements).values({
                productType: it.productType,
                productId: it.productId,
                movementType: "entrada",
                quantity: it.quantity,
                reason: "Venda (item removido)",
                userId: sellerId,
              });
            }
            await tx.delete(saleItems).where(eq(saleItems.id, it.id));
            subtotal -= Number(it.price) * it.quantity;
          }
          subtotal = Math.max(0, subtotal);
          itemsChanged = true;
          update.subtotal = String(subtotal);
          changes.itensRemovidos = toRemove.map((it) => ({ item: it.name, qtd: it.quantity, preco: Number(it.price) }));
          audit = { desc: audit.desc.replace(/(.*)$/, "(" + Object.keys(changes).join(", ") + ")"), details: changes };
        }

        // Preço unitário dos itens (não mexe no estoque): recalcula subtotal e total
        if (p.data.items?.length) {
          const current = await tx.select().from(saleItems).where(eq(saleItems.saleId, id));
          const priceChanges: Record<string, unknown>[] = [];
          for (const it of p.data.items) {
            const row = current.find((c) => c.id === it.id);
            if (!row || Number(row.price) === it.price) continue;
            await tx.update(saleItems).set({ price: String(it.price) }).where(eq(saleItems.id, it.id));
            priceChanges.push({ item: row.name, de: Number(row.price), para: it.price });
            row.price = String(it.price);
            itemsChanged = true;
          }
          if (priceChanges.length) {
            subtotal = current.reduce((sum, r) => sum + Number(r.price) * r.quantity, 0);
            update.subtotal = String(subtotal);
            changes.precoItens = priceChanges;
            audit = { desc: audit.desc.replace(/(.*)$/, "(" + Object.keys(changes).join(", ") + ")"), details: changes };
          }
        }

        // Itens acrescentados depois do fechamento: valida estoque, insere e dá baixa
        if (p.data.addItems?.length) {
          const sellerId = (req.user as JwtUser).sub;
          for (const it of p.data.addItems) {
            if (it.productType === "device") {
              const [dev] = await tx.select({ status: devices.status }).from(devices).where(eq(devices.id, it.productId)).for("update").limit(1);
              if (!dev) throw saleError(`Aparelho não encontrado: ${it.name}`);
              if (dev.status === "Vendido") throw saleError(`O aparelho "${it.name}" já foi vendido.`);
              await tx.update(devices).set({ status: "Vendido" }).where(eq(devices.id, it.productId));
            } else {
              const [acc] = await tx.select({ quantity: accessories.quantity }).from(accessories).where(eq(accessories.id, it.productId)).for("update").limit(1);
              if (!acc) throw saleError(`Acessório não encontrado: ${it.name}`);
              if (acc.quantity < it.quantity) throw saleError(`Estoque insuficiente de "${it.name}" (disponível: ${acc.quantity}).`);
              await tx.update(accessories).set({ quantity: acc.quantity - it.quantity }).where(eq(accessories.id, it.productId));
            }
            await tx.insert(saleItems).values({
              saleId: id,
              productType: it.productType,
              productId: it.productId,
              name: it.name,
              serial: it.serial ?? null,
              price: String(it.price),
              quantity: it.quantity,
              warrantyDays: it.warrantyDays ?? 0,
            });
            await tx.insert(stockMovements).values({
              productType: it.productType,
              productId: it.productId,
              movementType: "saida",
              quantity: it.quantity,
              reason: "Venda (item adicionado)",
              userId: sellerId,
            });
            subtotal += it.price * it.quantity;
          }
          itemsChanged = true;
          update.subtotal = String(subtotal);
          changes.itensAdicionados = p.data.addItems.map((it) => ({ item: it.name, qtd: it.quantity, preco: it.price }));
          audit = { desc: audit.desc.replace(/(.*)$/, "(" + Object.keys(changes).join(", ") + ")"), details: changes };
        }

        // Valor do aparelho de troca: atualiza a troca, o abatimento e o custo do aparelho que entrou no estoque
        let tradeDisc = Number(sale.tradeInDiscount);
        let tradeChanged = false;
        if (p.data.tradeInValue !== undefined && p.data.tradeInValue !== tradeDisc) {
          const [ti] = await tx.select().from(tradeIns).where(eq(tradeIns.saleId, id)).limit(1);
          if (!ti) {
            // venda sem aparelho de troca cadastrado: só ajusta o abatimento da entrada
            changes.valorTroca = { de: tradeDisc, para: p.data.tradeInValue };
            audit = { desc: audit.desc.replace(/(.*)$/, "(" + Object.keys(changes).join(", ") + ")"), details: changes };
            tradeDisc = p.data.tradeInValue;
            update.tradeInDiscount = String(tradeDisc);
            tradeChanged = true;
          } else {
            await tx.update(tradeIns).set({ value: String(p.data.tradeInValue) }).where(eq(tradeIns.id, ti.id));
            if (ti.imei) {
              await tx
                .update(devices)
                .set({ cost: String(p.data.tradeInValue) })
                .where(and(eq(devices.serialImei, ti.imei), eq(devices.supplier, "Troca (PDV)")));
            }
            changes.valorTroca = { de: tradeDisc, para: p.data.tradeInValue };
            audit = { desc: audit.desc.replace(/(.*)$/, "(" + Object.keys(changes).join(", ") + ")"), details: changes };
            tradeDisc = p.data.tradeInValue;
            update.tradeInDiscount = String(tradeDisc);
            tradeChanged = true;
          }
        }

        let total = Number(sale.total);
        if (p.data.discount !== undefined || itemsChanged || tradeChanged) {
          const discount = p.data.discount ?? Number(sale.discount);
          total = Math.max(0, subtotal - tradeDisc - discount);
          update.discount = String(discount);
          update.total = String(total);
        }
        if (p.data.total !== undefined) {
          total = p.data.total;
          update.total = String(total);
        }
        if (Object.keys(update).length) {
          await tx.update(sales).set(update).where(eq(sales.id, id));
        }

        // Pagamentos informados (um ou mais): mantém se já eram exatamente estes (preserva a
        // conferência financeira); se mudou, os novos voltam a "Aguardando" conferência.
        if (p.data.payments) {
          const existing = await tx.select().from(payments).where(eq(payments.saleId, id));
          const key = (m: string, a: number, i: number) => m + "|" + a.toFixed(2) + "|" + i;
          const oldKeys = existing.map((e) => key(e.method, Number(e.amount), e.installments ?? 1)).sort();
          const newKeys = p.data.payments.map((e) => key(e.method, e.amount, e.installments)).sort();
          if (JSON.stringify(oldKeys) !== JSON.stringify(newKeys)) {
            await tx.delete(payments).where(eq(payments.saleId, id));
            await tx.insert(payments).values(
              p.data.payments.map((e) => ({ saleId: id, method: e.method, amount: String(e.amount), installments: e.installments }))
            );
          }
        }

        // Forma de pagamento: substitui os pagamentos por um único do total.
        // Se já era exatamente esse pagamento, mantém (preserva a conferência financeira);
        // se mudou, o novo pagamento volta a "Aguardando" conferência.
        if (!p.data.payments && p.data.paymentMethod) {
          const existing = await tx.select().from(payments).where(eq(payments.saleId, id));
          const newInst = p.data.installments ?? 1;
          const same =
            existing.length === 1 &&
            existing[0].method === p.data.paymentMethod &&
            Number(existing[0].amount) === total &&
            (existing[0].installments ?? 1) === newInst;
          if (!same) {
            await tx.delete(payments).where(eq(payments.saleId, id));
            await tx.insert(payments).values({
              saleId: id,
              method: p.data.paymentMethod,
              amount: String(total),
              installments: newInst,
            });
          }
        }
      });
      if (audit) {
        const a = audit as { desc: string; details: Record<string, unknown> };
        await logAudit(req, { action: "sale.update", entity: "sale", entityId: id, description: a.desc, details: a.details });
      }
      return { ok: true };
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode;
      if (code === 404) return reply.code(404).send({ error: (err as Error).message });
      if (code === 409) return reply.code(409).send({ error: (err as Error).message });
      app.log.error(err);
      return reply.code(500).send({ error: "Falha ao editar a venda" });
    }
  });

  // POST /sales/:id/exchange — troca de aparelho numa venda já feita (ex.: defeito na garantia).
  // O item passa a ser o aparelho novo, mantendo a data e os pagamentos da venda original;
  // o aparelho devolvido volta ao estoque (disponível ou em manutenção). Se o novo for mais
  // caro, a diferença entra como um pagamento a mais.
  app.post("/sales/:id/exchange", { preHandler: requireCapability("editSales") }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const p = z
      .object({
        saleItemId: z.string().uuid(),
        newDeviceId: z.string().uuid(),
        newPrice: z.coerce.number().min(0).optional(), // padrão: mantém o valor do item original
        oldDeviceStatus: z.enum(["Disponível", "Em Manutenção"]).default("Em Manutenção"),
        reason: z.string().max(500).optional().default(""),
        warrantyDays: z.coerce.number().int().min(0).optional(),
        differencePayment: z
          .object({ method: paymentMethod, installments: z.coerce.number().int().min(1).default(1) })
          .optional(),
      })
      .safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: "Dados inválidos" });
    const userId = (req.user as JwtUser).sub;
    const d = p.data;

    try {
      let audit: { desc: string; details: Record<string, unknown> } | null = null;
      await db.transaction(async (tx) => {
        const [sale] = await tx.select().from(sales).where(eq(sales.id, id)).for("update").limit(1);
        if (!sale) throw saleError("Venda não encontrada.", 404);
        if (sale.returnedAt) throw saleError("Venda devolvida não pode ter troca de aparelho.");

        const [item] = await tx
          .select()
          .from(saleItems)
          .where(and(eq(saleItems.id, d.saleItemId), eq(saleItems.saleId, id)))
          .limit(1);
        if (!item) throw saleError("Item não pertence a esta venda.", 404);
        if (item.productType !== "device") throw saleError("Só é possível trocar aparelhos.");
        if (item.productId === d.newDeviceId) throw saleError("Escolha um aparelho diferente do atual.");

        const [dev] = await tx.select().from(devices).where(eq(devices.id, d.newDeviceId)).for("update").limit(1);
        if (!dev) throw saleError("Aparelho novo não encontrado.", 404);
        if (dev.status !== "Disponível") throw saleError(`O aparelho escolhido não está disponível (${dev.status}).`);

        const oldPrice = Number(item.price);
        const newPrice = d.newPrice ?? oldPrice;
        const difference = Math.round((newPrice - oldPrice) * item.quantity * 100) / 100;
        if (difference < 0) {
          throw saleError("O valor do aparelho novo não pode ser menor que o do original. Para devolver dinheiro, use a devolução.");
        }
        if (difference > 0 && !d.differencePayment) {
          throw saleError("Informe a forma de pagamento da diferença.");
        }

        // Aparelho devolvido: volta ao estoque
        let oldSerial = item.serial;
        if (item.productId) {
          const [oldDev] = await tx
            .select({ serialImei: devices.serialImei, serial: devices.serial })
            .from(devices)
            .where(eq(devices.id, item.productId))
            .limit(1);
          oldSerial = oldSerial || oldDev?.serialImei || oldDev?.serial || null;
          await tx
            .update(devices)
            .set({ status: d.oldDeviceStatus })
            .where(and(eq(devices.id, item.productId), eq(devices.status, "Vendido")));
          await tx.insert(stockMovements).values({
            productType: "device",
            productId: item.productId,
            movementType: "entrada",
            quantity: 1,
            reason: "Troca de aparelho (devolvido)",
            userId,
          });
        }

        // Aparelho novo: sai do estoque
        await tx.update(devices).set({ status: "Vendido" }).where(eq(devices.id, dev.id));
        await tx.insert(stockMovements).values({
          productType: "device",
          productId: dev.id,
          movementType: "saida",
          quantity: 1,
          reason: "Troca de aparelho (entregue)",
          userId,
        });

        // mesmo formato do PDV: "iPhone 13 128GB Azul"
        const cap = /^\d+$/.test(dev.capacity.trim()) ? `${dev.capacity.trim()}GB` : dev.capacity;
        const newName = [dev.model, cap, dev.color].filter(Boolean).join(" ").trim();
        const newSerial = dev.serialImei || dev.internalSerial || null;
        await tx
          .update(saleItems)
          .set({
            productId: dev.id,
            name: newName,
            serial: newSerial,
            price: String(newPrice),
            warrantyDays: d.warrantyDays ?? item.warrantyDays,
          })
          .where(eq(saleItems.id, item.id));

        if (difference > 0) {
          const subtotal = Number(sale.subtotal) + difference;
          const total = Number(sale.total) + difference;
          await tx.update(sales).set({ subtotal: String(subtotal), total: String(total) }).where(eq(sales.id, id));
          await tx.insert(payments).values({
            saleId: id,
            method: d.differencePayment!.method,
            amount: String(difference),
            installments: d.differencePayment!.installments,
          });
        }

        await tx.insert(saleExchanges).values({
          saleId: id,
          saleItemId: item.id,
          oldProductId: item.productId,
          oldName: item.name,
          oldSerial,
          oldPrice: String(oldPrice),
          oldDeviceStatus: d.oldDeviceStatus,
          newProductId: dev.id,
          newName,
          newSerial,
          newPrice: String(newPrice),
          difference: String(difference),
          reason: d.reason,
          userId,
        });

        const [cust] = await tx.select({ name: customers.name }).from(customers).where(eq(customers.id, sale.customerId ?? id)).limit(1);
        audit = {
          desc: `Trocou o aparelho da venda de ${cust?.name ?? "cliente"}: ${item.name} → ${newName}${difference > 0 ? ` (diferença ${brl(difference)})` : ""}`,
          details: { de: item.name, para: newName, diferenca: difference, aparelhoDevolvido: d.oldDeviceStatus, motivo: d.reason || null },
        };
      });
      if (audit) {
        const a = audit as { desc: string; details: Record<string, unknown> };
        await logAudit(req, { action: "sale.exchange", entity: "sale", entityId: id, description: a.desc, details: a.details });
      }
      return { ok: true };
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode;
      if (code === 404) return reply.code(404).send({ error: (err as Error).message });
      if (code === 409) return reply.code(409).send({ error: (err as Error).message });
      app.log.error(err);
      return reply.code(500).send({ error: "Falha ao registrar a troca de aparelho" });
    }
  });

  // POST /sales/:id/return — devolução/estorno total (somente admin)
  app.post("/sales/:id/return", { preHandler: requireCapability("returnSales") }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const p = z.object({ reason: z.string().max(500).optional().default("") }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: "Dados inválidos" });
    const userId = (req.user as JwtUser).sub;

    try {
      let retAudit: { total: string; customer: string } | null = null;
      await db.transaction(async (tx) => {
        const [sale] = await tx.select().from(sales).where(eq(sales.id, id)).for("update").limit(1);
        if (!sale) throw saleError("Venda não encontrada.", 404);
        if (sale.returnedAt) throw saleError("Esta venda já foi devolvida.");
        const [cust] = await tx.select({ name: customers.name }).from(customers).where(eq(customers.id, sale.customerId ?? id)).limit(1);
        retAudit = { total: sale.total, customer: cust?.name ?? "cliente" };

        const items = await tx.select().from(saleItems).where(eq(saleItems.saleId, id));
        // Restitui o estoque de cada item
        for (const it of items) {
          if (!it.productId) continue;
          if (it.productType === "device") {
            // Só reabilita se ainda estiver "Vendido" (evita reabrir aparelho já
            // revendido/em manutenção e causar venda dupla do mesmo IMEI)
            await tx
              .update(devices)
              .set({ status: "Disponível" })
              .where(and(eq(devices.id, it.productId), eq(devices.status, "Vendido")));
          } else {
            const [acc] = await tx
              .select({ quantity: accessories.quantity })
              .from(accessories)
              .where(eq(accessories.id, it.productId))
              .limit(1);
            if (acc) {
              await tx
                .update(accessories)
                .set({ quantity: acc.quantity + it.quantity })
                .where(eq(accessories.id, it.productId));
            }
          }
          await tx.insert(stockMovements).values({
            productType: it.productType,
            productId: it.productId,
            movementType: "entrada",
            quantity: it.quantity,
            reason: "Devolução",
            userId,
          });
        }

        await tx.insert(saleReturns).values({
          saleId: id,
          reason: p.data.reason,
          refundAmount: sale.total,
          userId,
        });
        await tx.update(sales).set({ returnedAt: new Date() }).where(eq(sales.id, id));
      });
      if (retAudit) {
        const r = retAudit as { total: string; customer: string };
        await logAudit(req, {
          action: "sale.return",
          entity: "sale",
          entityId: id,
          description: `Devolveu a venda de ${brl(r.total)} para ${r.customer}`,
          details: { total: r.total, reason: p.data.reason || null },
        });
      }
      return { ok: true };
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode;
      if (code === 404) return reply.code(404).send({ error: (err as Error).message });
      if (code === 409) return reply.code(409).send({ error: (err as Error).message });
      app.log.error(err);
      return reply.code(500).send({ error: "Falha ao processar a devolução" });
    }
  });
}

// Erro de validação de venda (estoque/disponibilidade) → 409 por padrão
function saleError(message: string, statusCode = 409) {
  return Object.assign(new Error(message), { statusCode });
}
