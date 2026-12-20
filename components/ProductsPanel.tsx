'use client';

import React, { useMemo, useState } from 'react';
import { Pencil, Plus, RefreshCw, RotateCcw, Search, Sparkles, Trash2, TrendingUp, X } from 'lucide-react';
import { Product } from '../types/store';
import {
  applySupplierMarkup,
  CATEGORIES,
  PRODUCTS,
  calculatePixPrice,
  formatBRL,
  formatInstallment,
} from '../data/defaults';
import ImageField from './ImageField';
import ApplePriceUpdaterModal from './ApplePriceUpdaterModal';
import { btnDanger, btnGhost, btnPrimary, Field, inputCls } from './ui';

const TAGS: Product['tag'][] = [
  'Mais Vendido',
  'Entrega Hoje DF',
  'Novidade',
  'Oferta Flash',
  'Favorito no DF',
  'Estoque Limitado',
];

const CATS = CATEGORIES.filter((c) => c.id !== 'Todos').map((c) => c.id) as Product['categoria'][];

// Mapa rápido dos custos de atacado originais da GSM Digital
const DEFAULT_BY_ID = new Map<string, Product>(PRODUCTS.map((p) => [p.id, p]));

function enrichProductWithWholesale(p: Product): Product {
  const def = DEFAULT_BY_ID.get(p.id);
  const precoCusto =
    typeof p.precoCusto === 'number' && p.precoCusto > 0
      ? p.precoCusto
      : def?.precoCusto ?? Number((p.precoPor / 1.38).toFixed(2));

  // Se o produto no banco ainda estava com o preço antigo igual ao atacado (sem margem), aplica a margem de giro
  const needsMarkupFix =
    p.id.startsWith('gsm-') && Math.abs(p.precoPor - precoCusto) < 0.05;

  if (needsMarkupFix) {
    const { precoPor, precoDe } = applySupplierMarkup(precoCusto);
    const maxParcelasSemJuros = precoPor >= 200 ? 12 : precoPor >= 80 ? 6 : 3;
    return {
      ...p,
      precoCusto,
      precoDe,
      precoPor,
      maxParcelasSemJuros,
      precoPix: calculatePixPrice(precoPor),
      parcelamento: formatInstallment(precoPor, maxParcelasSemJuros),
    };
  }

  return {
    ...p,
    precoCusto,
  };
}

function calcProfitMetrics(precoCusto: number, precoPor: number, precoPix: number) {
  const cost = Math.max(0, Number(precoCusto) || 0);
  const sale = Math.max(0, Number(precoPor) || 0);
  const pix = Math.max(0, Number(precoPix) || calculatePixPrice(sale));
  const profitSale = sale - cost;
  const profitPctSale = cost > 0 ? (profitSale / cost) * 100 : 0;
  const profitPix = pix - cost;
  const profitPctPix = cost > 0 ? (profitPix / cost) * 100 : 0;
  return {
    cost,
    sale,
    pix,
    profitSale,
    profitPctSale,
    profitPix,
    profitPctPix,
  };
}

interface Props {
  products: Product[];
  isPublished: boolean;
  publish: (next: Product[], okMsg?: string) => Promise<boolean>;
}

function emptyProduct(): Product {
  return {
    id: `p-${Date.now().toString(36)}`,
    nome: '',
    categoria: CATS[0],
    precoCusto: 20,
    precoDe: 36.9,
    precoPor: 28.9,
    precoPix: calculatePixPrice(28.9),
    parcelamento: '',
    maxParcelasSemJuros: 3,
    avaliacao: 5,
    avaliacoesCount: 0,
    tag: 'Novidade',
    imagem: '',
    descricao: '',
    estoque: 10,
  };
}

export default function ProductsPanel({ products, isPublished, publish }: Props) {
  const [search, setSearch] = useState('');
  const [cat, setCat] = useState('Todos');
  const [visibleCount, setVisibleCount] = useState(120);
  const [editing, setEditing] = useState<Product | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [saving, setSaving] = useState(false);
  const [syncingSupplier, setSyncingSupplier] = useState(false);
  const [syncingSouza, setSyncingSouza] = useState(false);
  const [appleModalOpen, setAppleModalOpen] = useState(false);

  const enrichedProducts = useMemo(
    () => products.map(enrichProductWithWholesale),
    [products]
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return enrichedProducts.filter(
      (p) => (cat === 'Todos' || p.categoria === cat) && (!q || p.nome.toLowerCase().includes(q))
    );
  }, [enrichedProducts, search, cat]);

  const summary = useMemo(() => {
    if (enrichedProducts.length === 0) {
      return { avgMarginSale: 0, avgMarginPix: 0, supplierCount: 0 };
    }
    let totalPctSale = 0;
    let totalPctPix = 0;
    let validCount = 0;
    let supplierCount = 0;
    for (const p of enrichedProducts) {
      if (p.id.startsWith('gsm-')) supplierCount++;
      const m = calcProfitMetrics(p.precoCusto ?? 0, p.precoPor, p.precoPix);
      if (m.cost > 0) {
        totalPctSale += m.profitPctSale;
        totalPctPix += m.profitPctPix;
        validCount++;
      }
    }
    return {
      avgMarginSale: validCount > 0 ? totalPctSale / validCount : 0,
      avgMarginPix: validCount > 0 ? totalPctPix / validCount : 0,
      supplierCount,
    };
  }, [enrichedProducts]);

  const openNew = () => {
    setEditing(emptyProduct());
    setIsNew(true);
  };
  const openEdit = (p: Product) => {
    setEditing({ ...p });
    setIsNew(false);
  };

  const syncFromEndpoint = async (
    endpoint: string,
    supplierLabel: string,
    setLoading: (v: boolean) => void
  ) => {
    setLoading(true);
    try {
      const res = await fetch(endpoint);
      const data = await res.json();
      if (!res.ok || !Array.isArray(data.products)) {
        throw new Error(data.error || `Falha ao sincronizar ${supplierLabel}`);
      }
      const supplierMap = new Map<string, Product>(
        data.products.map((p: Product) => [p.id, p])
      );
      const updated = enrichedProducts.map((p) => {
        const live = supplierMap.get(p.id);
        if (!live) return p;
        supplierMap.delete(p.id);
        return {
          ...p,
          nome: live.nome,
          precoCusto: live.precoCusto,
          precoDe: live.precoDe,
          precoPor: live.precoPor,
          precoPix: live.precoPix,
          parcelamento: live.parcelamento,
          imagem: live.imagem || p.imagem,
          estoque: live.estoque,
        };
      });
      const newItems = Array.from(supplierMap.values());
      const merged = [...newItems, ...updated];
      await publish(
        merged,
        `Sincronizado com ${supplierLabel} (${data.products.length} produtos verificados, ${newItems.length} novos).`
      );
    } catch (e) {
      alert(`Erro ao sincronizar com ${supplierLabel}: ${(e as Error).message}`);
    } finally {
      setLoading(false);
    }
  };

  const syncSupplierNow = () =>
    syncFromEndpoint('/api/supplier-sync?chunked=1', 'GSM Digital', setSyncingSupplier);

  const syncSouzaNow = () =>
    syncFromEndpoint('/api/sousa-sync', 'Souza Eletrônicos', setSyncingSouza);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    const precoCusto = Math.max(0, Number(editing.precoCusto) || 0);
    const precoPor = Number(editing.precoPor);
    const parcelas = Number(editing.maxParcelasSemJuros) || 1;
    const final: Product = {
      ...editing,
      nome: editing.nome.trim(),
      descricao: editing.descricao.trim(),
      precoCusto,
      precoDe: Number(editing.precoDe) || precoPor,
      precoPor,
      precoPix: calculatePixPrice(precoPor),
      maxParcelasSemJuros: parcelas,
      parcelamento: formatInstallment(precoPor, parcelas),
      estoque: Math.max(0, Math.floor(Number(editing.estoque) || 0)),
    };
    setSaving(true);
    const next = isNew
      ? [final, ...enrichedProducts]
      : enrichedProducts.map((p) => (p.id === final.id ? final : p));
    const ok = await publish(next, isNew ? 'Produto criado e publicado.' : 'Produto atualizado.');
    setSaving(false);
    if (ok) setEditing(null);
  };

  const remove = async (p: Product) => {
    if (!window.confirm(`Excluir "${p.nome}"? Essa ação publica a remoção na loja.`)) return;
    await publish(
      enrichedProducts.filter((x) => x.id !== p.id),
      'Produto excluído.'
    );
  };

  const restoreDefaults = async () => {
    if (!window.confirm('Substituir o catálogo atual pelo catálogo padrão com margem de giro?'))
      return;
    await publish(PRODUCTS, 'Catálogo padrão publicado com margem de lucro.');
  };

  const set = <K extends keyof Product>(k: K, v: Product[K]) =>
    setEditing((cur) => (cur ? { ...cur, [k]: v } : cur));

  const applyAutoMarginToEditing = () => {
    if (!editing) return;
    const cost = Number(editing.precoCusto) || 0;
    if (cost <= 0) return;
    const { precoPor, precoDe } = applySupplierMarkup(cost);
    setEditing({
      ...editing,
      precoPor,
      precoDe,
      precoPix: calculatePixPrice(precoPor),
    });
  };

  return (
    <section className="space-y-3.5 sm:space-y-4">
      <div className="flex flex-col sm:flex-row gap-2.5 sm:items-center sm:justify-between">
        <div>
          <h2 className="text-base sm:text-lg font-bold">Produtos ({enrichedProducts.length})</h2>
          <p className="text-xs text-neutral-500">
            {isPublished
              ? 'Catálogo publicado — sincronizado com fornecedor GSM Digital Acessórios.'
              : 'Sincronização automática ativa com GSM Digital Acessórios.'}
          </p>
        </div>
        <div className="grid grid-cols-2 sm:flex sm:flex-wrap gap-2">
          <button
            onClick={() => setAppleModalOpen(true)}
            className={`${btnGhost} !px-2.5 !py-2 text-xs sm:text-sm border-emerald-500/30 bg-emerald-950/20 hover:bg-emerald-950/40 text-emerald-300`}
            title="Atualizar preços de iPhones, Apple Watch, MacBooks, iPads e Acessórios via lista do WhatsApp"
          >
            <Sparkles size={15} className="text-emerald-400 shrink-0" />
            <span className="truncate">Lista Apple (WhatsApp)</span>
          </button>
          <button
            onClick={syncSupplierNow}
            disabled={syncingSupplier || syncingSouza}
            className={`${btnGhost} !px-2.5 !py-2 text-xs sm:text-sm`}
            title="Buscar novos produtos, preços de atacado e estoque direto de gsmdigitalacessorios.com.br"
          >
            <RefreshCw size={15} className={syncingSupplier ? 'animate-spin text-emerald-400 shrink-0' : 'text-emerald-400 shrink-0'} />
            <span className="truncate">{syncingSupplier ? 'Sincronizando…' : 'Sincronizar GSM'}</span>
          </button>
          <button
            onClick={syncSouzaNow}
            disabled={syncingSouza || syncingSupplier}
            className={`${btnGhost} !px-2.5 !py-2 text-xs sm:text-sm`}
            title="Sincronizar produtos de sousagamestecnologia.kyte.site/pt-BR (Souza Eletrônicos)"
          >
            <RefreshCw size={15} className={syncingSouza ? 'animate-spin text-sky-400 shrink-0' : 'text-sky-400 shrink-0'} />
            <span className="truncate">{syncingSouza ? 'Sincronizando…' : 'Sincronizar Souza'}</span>
          </button>
          <button onClick={restoreDefaults} className={`${btnGhost} !px-2.5 !py-2 text-xs sm:text-sm`}>
            <RotateCcw size={15} className="shrink-0" />
            <span className="truncate">{isPublished ? 'Restaurar padrão' : 'Publicar padrão'}</span>
          </button>
          <button onClick={openNew} className={`${btnPrimary} col-span-2 sm:col-span-1 !py-2.5 text-xs sm:text-sm`}>
            <Plus size={16} /> Novo produto
          </button>
        </div>
      </div>

      {/* Resumo de Atacado & Margem de Lucro (Compacto no Celular) */}
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 sm:gap-2.5">
        <div className="col-span-2 sm:col-span-1 rounded-xl border border-neutral-800 bg-neutral-950/90 p-2.5 sm:p-3">
          <span className="text-[10px] sm:text-[11px] uppercase tracking-wider text-neutral-400 font-semibold">
            Fornecedor GSM Digital
          </span>
          <p className="text-sm sm:text-base font-bold text-white mt-0.5">
            {summary.supplierCount} produtos sincronizados
          </p>
          <span className="text-[10px] sm:text-[11px] text-neutral-500">
            Valor de atacado monitorado em tempo real
          </span>
        </div>
        <div className="rounded-xl border border-emerald-500/25 bg-emerald-950/15 p-2.5 sm:p-3">
          <span className="text-[10px] sm:text-[11px] uppercase tracking-wider text-emerald-400 font-semibold flex items-center gap-1">
            <TrendingUp size={12} /> Margem Média
          </span>
          <p className="text-sm sm:text-base font-bold text-emerald-400 mt-0.5">
            +{summary.avgMarginSale.toFixed(1)}%
          </p>
          <span className="text-[10px] sm:text-[11px] text-neutral-400">
            Sobre o atacado
          </span>
        </div>
        <div className="rounded-xl border border-emerald-500/20 bg-neutral-950/90 p-2.5 sm:p-3">
          <span className="text-[10px] sm:text-[11px] uppercase tracking-wider text-neutral-400 font-semibold">
            Lucro no PIX
          </span>
          <p className="text-sm sm:text-base font-bold text-emerald-300 mt-0.5">
            +{summary.avgMarginPix.toFixed(1)}%
          </p>
          <span className="text-[10px] sm:text-[11px] text-neutral-500">
            Margem líquida PIX
          </span>
        </div>
      </div>

      <div className="flex flex-col sm:flex-row gap-2">
        <div className="relative flex-1">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-neutral-500" />
          <input
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setVisibleCount(120);
            }}
            placeholder="Buscar produto…"
            className={`${inputCls} pl-9`}
          />
        </div>
        <select
          value={cat}
          onChange={(e) => {
            setCat(e.target.value);
            setVisibleCount(120);
          }}
          className={`${inputCls} sm:w-72`}
        >
          <option value="Todos">Todas as categorias</option>
          {CATS.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      </div>

      <ul className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
        {filtered.slice(0, visibleCount).map((p) => {
          const m = calcProfitMetrics(p.precoCusto ?? 0, p.precoPor, p.precoPix);
          const isOutOfStock = (p.estoque ?? 0) <= 0;
          return (
            <li
              key={p.id}
              className={`flex gap-3 rounded-xl border p-3 ${
                isOutOfStock
                  ? 'border-red-900/50 bg-red-950/15'
                  : 'border-neutral-800 bg-neutral-950'
              }`}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={p.imagem}
                alt={p.nome}
                loading="lazy"
                className={`w-16 h-16 rounded-lg object-contain bg-white p-1 shrink-0 ${
                  isOutOfStock ? 'opacity-55 grayscale' : ''
                }`}
              />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-start gap-1.5">
                  <p
                    className={`text-sm font-medium leading-snug line-clamp-2 flex-1 ${
                      isOutOfStock ? 'line-through decoration-red-500/80 text-neutral-400' : ''
                    }`}
                  >
                    {p.nome}
                  </p>
                  {isOutOfStock && (
                    <span className="shrink-0 rounded-md bg-red-600 px-1.5 py-0.5 text-[10px] font-black uppercase tracking-wider text-white">
                      Em falta
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs">
                  <span className="text-neutral-400">
                    Atacado: <strong className="text-neutral-200">{formatBRL(m.cost)}</strong>
                  </span>
                  <span className={isOutOfStock ? 'text-neutral-500 line-through font-bold' : 'text-emerald-400 font-bold'}>
                    Venda: {formatBRL(m.sale)}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                  <span className="inline-flex items-center gap-1 rounded-md bg-emerald-500/15 border border-emerald-500/30 px-1.5 py-0.5 text-[11px] font-bold text-emerald-300">
                    Lucro: +{formatBRL(m.profitSale)} (+{m.profitPctSale.toFixed(0)}%)
                  </span>
                  <span className="inline-flex items-center rounded-md bg-neutral-900 border border-neutral-800 px-1.5 py-0.5 text-[10px] text-neutral-400">
                    No PIX: +{formatBRL(m.profitPix)} (+{m.profitPctPix.toFixed(0)}%)
                  </span>
                </div>

                <p className={`text-[11px] ${isOutOfStock ? 'text-red-400 font-semibold' : 'text-neutral-500'}`}>
                  {isOutOfStock ? 'Em falta (Estoque: 0)' : `Estoque: ${p.estoque}`} · {p.tag}
                </p>
              </div>
              <div className="flex flex-col gap-1 shrink-0">
                <button onClick={() => openEdit(p)} className={btnGhost} aria-label="Editar">
                  <Pencil size={14} />
                </button>
                <button onClick={() => remove(p)} className={btnDanger} aria-label="Excluir">
                  <Trash2 size={14} />
                </button>
              </div>
            </li>
          );
        })}
        {filtered.length === 0 && (
          <li className="text-sm text-neutral-500 col-span-full py-8 text-center">
            Nenhum produto encontrado.
          </li>
        )}
      </ul>

      {filtered.length > visibleCount && (
        <div className="flex flex-col sm:flex-row items-center justify-center gap-2 pt-2">
          <button
            type="button"
            onClick={() => setVisibleCount((c) => c + 120)}
            className={`${btnGhost} text-xs sm:text-sm`}
          >
            Mostrar mais ({Math.min(120, filtered.length - visibleCount)} de {filtered.length - visibleCount} restantes)
          </button>
          <span className="text-xs text-neutral-500">
            Exibindo {visibleCount} de {filtered.length} produtos
          </span>
        </div>
      )}

      {editing && (
        <div className="fixed inset-0 z-40 bg-black/75 flex items-end sm:items-center justify-center">
          <form
            onSubmit={save}
            className="w-full sm:max-w-2xl max-h-[92dvh] overflow-y-auto rounded-t-2xl sm:rounded-2xl bg-neutral-950 border border-neutral-800 p-3.5 sm:p-6 space-y-3.5 sm:space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-sm sm:text-base">{isNew ? 'Novo produto' : 'Editar produto'}</h3>
              <button type="button" onClick={() => setEditing(null)} className={`${btnGhost} !p-2`} aria-label="Fechar">
                <X size={16} />
              </button>
            </div>

            <Field label="Nome">
              <input
                required
                value={editing.nome}
                onChange={(e) => set('nome', e.target.value)}
                className={inputCls}
              />
            </Field>

            <div className="grid grid-cols-2 gap-2.5 sm:gap-3">
              <div className="col-span-2 sm:col-span-1">
                <Field label="Categoria">
                  <select
                    value={editing.categoria}
                    onChange={(e) => set('categoria', e.target.value as Product['categoria'])}
                    className={inputCls}
                  >
                    {CATS.map((c) => (
                      <option key={c}>{c}</option>
                    ))}
                  </select>
                </Field>
              </div>
              <div className="col-span-2 sm:col-span-1">
                <Field label="Selo">
                  <select
                    value={editing.tag}
                    onChange={(e) => set('tag', e.target.value as Product['tag'])}
                    className={inputCls}
                  >
                    {TAGS.map((t) => (
                      <option key={t}>{t}</option>
                    ))}
                  </select>
                </Field>
              </div>

              <div className="col-span-2 sm:col-span-1">
                <Field
                  label="Custo Fornecedor / Atacado (R$)"
                  hint="Preço pago no fornecedor."
                >
                  <div className="flex gap-2">
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      inputMode="decimal"
                      value={editing.precoCusto ?? 0}
                      onChange={(e) => set('precoCusto', e.target.value as unknown as number)}
                      className={inputCls}
                    />
                    <button
                      type="button"
                      onClick={applyAutoMarginToEditing}
                      className={`${btnGhost} shrink-0 !px-3`}
                      title="Calcular preço de venda automaticamente com a margem de giro"
                    >
                      <Sparkles size={14} className="text-emerald-400" /> Giro
                    </button>
                  </div>
                </Field>
              </div>

              <div className="col-span-1">
                <Field label="Preço Venda / PIX (R$)">
                  <input
                    required
                    type="number"
                    step="0.01"
                    min="0.01"
                    inputMode="decimal"
                    value={editing.precoPor}
                    onChange={(e) => set('precoPor', e.target.value as unknown as number)}
                    className={inputCls}
                  />
                </Field>
              </div>

              <div className="col-span-1">
                <Field label="Preço De / Âncora (R$)">
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    inputMode="decimal"
                    value={editing.precoDe}
                    onChange={(e) => set('precoDe', e.target.value as unknown as number)}
                    className={inputCls}
                  />
                </Field>
              </div>

              <div className="col-span-1">
                <Field label="Máx. Parcelas Cartão">
                  <input
                    type="number"
                    min="1"
                    max="12"
                    inputMode="numeric"
                    value={editing.maxParcelasSemJuros}
                    onChange={(e) => set('maxParcelasSemJuros', e.target.value as unknown as number)}
                    className={inputCls}
                  />
                </Field>
              </div>
              <div className="col-span-1">
                <Field label="Estoque">
                  <input
                    type="number"
                    min="0"
                    inputMode="numeric"
                    value={editing.estoque}
                    onChange={(e) => set('estoque', e.target.value as unknown as number)}
                    className={inputCls}
                  />
                </Field>
              </div>
            </div>

            {/* Simulador de Lucro em Tempo Real */}
            {(() => {
              const m = calcProfitMetrics(
                Number(editing.precoCusto) || 0,
                Number(editing.precoPor) || 0,
                calculatePixPrice(Number(editing.precoPor) || 0)
              );
              return (
                <div className="rounded-xl border border-emerald-500/30 bg-emerald-950/20 p-2.5 sm:p-3.5 space-y-1.5">
                  <p className="text-[11px] sm:text-xs font-bold uppercase tracking-wider text-emerald-400">
                    Resumo da Sua Margem neste Produto
                  </p>
                  <div className="grid grid-cols-3 gap-1.5 sm:gap-2 text-[11px] sm:text-xs">
                    <div className="bg-neutral-950/80 rounded-lg p-2 border border-neutral-800">
                      <span className="text-neutral-400 block truncate">Custo</span>
                      <strong className="text-xs sm:text-sm text-white">{formatBRL(m.cost)}</strong>
                    </div>
                    <div className="bg-neutral-950/80 rounded-lg p-2 border border-emerald-500/30">
                      <span className="text-neutral-400 block truncate">Lucro ({formatBRL(m.sale)})</span>
                      <strong className="text-xs sm:text-sm text-emerald-400">
                        +{formatBRL(m.profitSale)}
                      </strong>
                    </div>
                    <div className="bg-neutral-950/80 rounded-lg p-2 border border-neutral-800">
                      <span className="text-neutral-400 block truncate">Margem %</span>
                      <strong className="text-xs sm:text-sm text-emerald-300">
                        {m.profitPctSale >= 0 ? '+' : ''}
                        {m.profitPctSale.toFixed(1)}%
                      </strong>
                    </div>
                  </div>
                </div>
              );
            })()}

            <Field label="Foto do produto">
              <ImageField value={editing.imagem} onChange={(u) => set('imagem', u)} folder="produtos" />
            </Field>

            <Field label="Descrição">
              <textarea
                rows={3}
                value={editing.descricao}
                onChange={(e) => set('descricao', e.target.value)}
                className={inputCls}
              />
            </Field>

            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={() => setEditing(null)} className={btnGhost}>
                Cancelar
              </button>
              <button type="submit" disabled={saving || !editing.imagem} className={btnPrimary}>
                {saving ? 'Publicando…' : 'Salvar e publicar'}
              </button>
            </div>
          </form>
        </div>
      )}

      <ApplePriceUpdaterModal
        isOpen={appleModalOpen}
        onClose={() => setAppleModalOpen(false)}
        products={enrichedProducts}
        publish={publish}
      />
    </section>
  );
}
