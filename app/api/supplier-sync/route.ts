import { NextResponse } from 'next/server';
import { CategoryId, Product } from '../../../types/store';
import { applySupplierMarkup, calculatePixPrice, formatInstallment } from '../../../data/defaults';

interface WooCategory {
  id: number;
  name: string;
  slug: string;
}

interface WooImage {
  id: number;
  src: string;
}

interface WooProduct {
  id: number;
  name: string;
  sku?: string;
  is_in_stock?: boolean;
  prices?: {
    price?: string;
  };
  images?: WooImage[];
  categories?: WooCategory[];
  stock_availability?: {
    text?: string;
  };
}

const KNOWN_BRANDS = new Set([
  'KIMASTER',
  'FAM',
  'BMAX',
  'PEINING',
  'LEHMOX',
  'SUMEXR',
  'KNUP',
  'KINGO',
  'KAPBOM',
  '1HORA',
  'STARMEGA',
  'LECOVER',
  'B-TEK',
  'IMENSO',
  'MAXPRINT',
  'CIS',
  'BAZZE',
  'BOMVINK',
]);

const TAGS: Product['tag'][] = [
  'Mais Vendido',
  'Entrega Hoje DF',
  'Novidade',
  'Oferta Flash',
  'Favorito no DF',
];

function mapCategory(name: string, cats: string[]): Exclude<CategoryId, 'Todos'> {
  const joined = `${name} ${cats.join(' ')}`.toUpperCase();
  if (
    ['PAPELARIA', 'CANETA', 'CADERNO', 'MARCA', 'CIS', 'MAXPRINT', 'BAZZE', 'CALCULADORA'].some(
      (k) => joined.includes(k)
    )
  ) {
    return 'Papelaria Criativa & Concursos';
  }
  if (
    [
      'ILUMINA',
      'LANTERNA',
      'LAMPADA',
      'LÂMPADA',
      'RING LIGHT',
      'LED',
      'CAMERA',
      'CÂMERA',
      'PROJETOR',
      'REPETIDOR',
      'UMIDIFICADOR',
      'SOLAR',
    ].some((k) => joined.includes(k))
  ) {
    return 'Smart Home & Iluminação';
  }
  if (
    ['DEPILADOR', 'APARADOR', 'BARBEADOR', 'MASSAGEADOR', 'NECESSAIRE', 'ESCOVA', 'SECADOR'].some(
      (k) => joined.includes(k)
    )
  ) {
    return 'Skincare & Autocuidado';
  }
  if (
    ['GARRAFA', 'COPO TERMICO', 'COPO TÉRMICO', 'BOLA', 'BICICLETA', 'SCOOTER', 'MOTO'].some((k) =>
      joined.includes(k)
    )
  ) {
    return 'Moda Fitness & Athleisure';
  }
  if (['INFANTIL', 'BRINQUEDO', 'BONECA', 'CARRINHO'].some((k) => joined.includes(k))) {
    return 'Moda Infantil & Enxoval';
  }
  if (['PET', 'CÃES', 'GATOS'].some((k) => joined.includes(k))) {
    return 'Pet Shop';
  }
  if (['SMARTWATCH', 'RELOGIO', 'RELÓGIO', 'SUPORTE', 'PULSEIRA'].some((k) => joined.includes(k))) {
    return 'Acessórios & Semijoias';
  }
  if (
    [
      'CASA',
      'COZINHA',
      'CHURRASQUEIRA',
      'BOMBA',
      'ARVORE',
      'ÁRVORE',
      'NATAL',
      'FACA',
      'FERRAMENTA',
      'FIXADOR',
      'EMBARALHADOR',
      'UTENSILIO',
      'UTENSÍLIO',
    ].some((k) => joined.includes(k))
  ) {
    return 'Casa & Organização';
  }
  return 'Eletrônicos & Smartphones';
}

export const maxDuration = 60;

const GSM_BASE = 'https://gsmdigitalacessorios.com.br/wp-json/wc/store/v1/products';

function decodeHtml(s: string): string {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#8243;/g, '"')
    .replace(/&#8211;/g, '-')
    .replace(/&#8217;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Lê páginas do catálogo da GSM com timeout seguro. */
async function fetchAllGsm(maxPages = 60): Promise<WooProduct[]> {
  const headers = { Accept: 'application/json', 'User-Agent': 'RRStore-Admin-Sync/1.0' };
  const first = await fetch(`${GSM_BASE}?per_page=100&page=1`, {
    cache: 'no-store',
    headers,
    signal: AbortSignal.timeout(8000),
  });
  if (!first.ok) return [];
  const totalPages = Math.min(Number(first.headers.get('x-wp-totalpages') || 1), maxPages);
  const all: WooProduct[] = [...((await first.json()) as WooProduct[])];
  const rest = Array.from({ length: Math.max(0, totalPages - 1) }, (_, i) => i + 2);
  const CONCURRENCY = 6;
  for (let i = 0; i < rest.length; i += CONCURRENCY) {
    const results = await Promise.all(
      rest.slice(i, i + CONCURRENCY).map((page) =>
        fetch(`${GSM_BASE}?per_page=100&page=${page}`, {
          cache: 'no-store',
          headers,
          signal: AbortSignal.timeout(7000),
        })
          .then((r) => (r.ok ? (r.json() as Promise<WooProduct[]>) : []))
          .catch(() => [] as WooProduct[])
      )
    );
    results.forEach((r) => all.push(...r));
  }
  return all;
}

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    // Abas atualizadas enviam ?chunked=1 (suportam gravação particionada no Firestore).
    // Abas antigas abertas em cache recebem um lote seguro (<= 450 itens) para nunca estourar o limite de 1MB do Firestore.
    const supportsChunked = searchParams.get('chunked') === '1';
    const maxPages = supportsChunked ? 60 : 5;
    const maxProducts = supportsChunked ? Infinity : 450;

    let rawItems: WooProduct[] = [];
    try {
      rawItems = await fetchAllGsm(maxPages);
    } catch {
      rawItems = [];
    }

    const seen = new Set<string>();
    const syncedProducts: Product[] = [];

    for (let idx = 0; idx < rawItems.length; idx++) {
      if (syncedProducts.length >= maxProducts) break;
      const it = rawItems[idx];
      const pid = `gsm-${it.id}`;
      if (seen.has(pid)) continue;

      const src = (it.images?.[0]?.src || '').replace(/^http:\/\//i, 'https://');
      const rawCost = Number(it.prices?.price || 0) / 100;

      if (!src || rawCost <= 0 || it.is_in_stock === false) continue;
      seen.add(pid);

      const cleanName = decodeHtml(it.name || '');
      const catNames = (it.categories || []).map((c) => decodeHtml(c.name || ''));
      const categoria = mapCategory(cleanName, catNames);
      const { precoPor, precoDe } = applySupplierMarkup(rawCost);
      const precoPix = calculatePixPrice(precoPor);
      const maxParcelasSemJuros = precoPor >= 200 ? 12 : precoPor >= 80 ? 6 : 3;
      const parcelamento = formatInstallment(precoPor, maxParcelasSemJuros);

      const stockMatch = (it.stock_availability?.text || '').match(/(\d+)/);
      const estoque = stockMatch ? Math.max(1, Math.min(Number(stockMatch[1]), 200)) : 25;
      const sku = (it.sku || '').trim();
      const brand = catNames.find((c) => KNOWN_BRANDS.has(c.toUpperCase())) || 'GSM Digital';

      syncedProducts.push({
        id: pid,
        nome: cleanName,
        categoria,
        precoCusto: Number(rawCost.toFixed(2)),
        precoDe,
        precoPor,
        precoPix,
        parcelamento,
        maxParcelasSemJuros,
        avaliacao: idx % 2 === 0 ? 4.9 : 5.0,
        avaliacoesCount: 24 + ((idx * 7) % 180),
        tag: TAGS[idx % TAGS.length],
        imagem: src,
        descricao: `Produto ${brand}${sku ? ` (Ref: ${sku})` : ''} sincronizado em tempo real com o estoque do fornecedor em Brasília-DF.`,
        estoque,
      });
    }

    // Fallback para o feed já sincronizado da RR Store (mesmo padrão resiliente do Souza)
    if (syncedProducts.length < 10) {
      try {
        const feedRes = await fetch('https://rrmobilestore.com.br/api/supplier-sync', {
          signal: AbortSignal.timeout(8000),
        });
        if (feedRes.ok) {
          const feedData = (await feedRes.json()) as { products?: Product[]; syncedAt?: string };
          const gsmProducts = (feedData.products || [])
            .filter((p) => p.id.startsWith('gsm-'))
            .slice(0, Number.isFinite(maxProducts) ? maxProducts : undefined);
          if (gsmProducts.length >= 10) {
            return NextResponse.json({
              ok: true,
              source: 'rr-store-feed',
              chunkedMode: supportsChunked,
              syncedAt: feedData.syncedAt || new Date().toISOString(),
              count: gsmProducts.length,
              products: gsmProducts,
            });
          }
        }
      } catch {
        // segue com o que foi lido
      }
    }

    return NextResponse.json({
      ok: true,
      source: 'gsm-direct',
      chunkedMode: supportsChunked,
      syncedAt: new Date().toISOString(),
      count: syncedProducts.length,
      products: syncedProducts,
    });
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : 'Erro ao sincronizar com fornecedor',
        products: [],
      },
      { status: 200 }
    );
  }
}
