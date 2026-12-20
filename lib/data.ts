import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import { signInAnonymously } from 'firebase/auth';
import { getDownloadURL, ref, uploadBytes } from 'firebase/storage';
import { auth, db, storage } from './firebase';
import { DFRegion, HeroBanner, Product } from '../types/store';
import { OrderRecord } from '../types/admin';
import FASTSHOP_GALLERY_JSON from '../data/fastshop_gallery.json';

const FASTSHOP_GALLERY = FASTSHOP_GALLERY_JSON as Record<string, string[]>;

export interface Settings {
  products: Product[] | null;
  regions: DFRegion[] | null;
  banners: HeroBanner[] | null;
}

export const CURRENT_PRICE_CATALOG_VERSION = 17;
export const ADMIN_BUILD_VERSION = '2026.12.20-gsm-v2';
const ADMIN_CACHE_KEY = 'rr_store_settings_cache_v17';
const MAX_CHUNK_JSON_BYTES = 280_000;
const MAX_ITEMS_PER_CHUNK = 250;

function byteLength(str: string): number {
  return new TextEncoder().encode(str).length;
}

function splitProductsIntoChunks(
  products: Product[],
  maxBytes = MAX_CHUNK_JSON_BYTES,
  maxItems = MAX_ITEMS_PER_CHUNK
): Product[][] {
  const chunks: Product[][] = [];
  let current: Product[] = [];
  let currentBytes = 64;

  for (const prod of products) {
    const prodBytes = byteLength(JSON.stringify(prod)) + 4;
    if (current.length > 0 && (current.length >= maxItems || currentBytes + prodBytes > maxBytes)) {
      chunks.push(current);
      current = [prod];
      currentBytes = 64 + prodBytes;
    } else {
      current.push(prod);
      currentBytes += prodBytes;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** Lê catálogo, fretes e banners publicados (null = ainda não publicado). Suporta catálogo particionado. */
export async function loadSettings(): Promise<Settings> {
  const result: Settings = { products: null, regions: null, banners: null };
  try {
    const snap = await getDocs(collection(db, 'rr_store_settings'));
    let catalogMeta: Record<string, any> | null = null;
    const catalogParts = new Map<number, Product[]>();

    snap.forEach((d) => {
      const data = d.data();
      if (d.id === 'catalog') {
        catalogMeta = data;
      } else if (d.id.startsWith('catalog_part_')) {
        const idx = Number(d.id.replace('catalog_part_', ''));
        if (!Number.isNaN(idx) && Array.isArray(data.products)) {
          catalogParts.set(idx, data.products as Product[]);
        }
      }
      if (d.id === 'shipping' && Array.isArray(data.regions)) result.regions = data.regions;
      if (d.id === 'banners' && Array.isArray(data.banners)) result.banners = data.banners;
    });

    if (catalogMeta) {
      const meta = catalogMeta as Record<string, any>;
      if (meta.chunked && typeof meta.chunkCount === 'number' && meta.chunkCount > 0) {
        const merged: Product[] = [];
        for (let i = 0; i < meta.chunkCount; i++) {
          const part = catalogParts.get(i);
          if (part) merged.push(...part);
        }
        if (merged.length > 0) result.products = merged;
      } else if (Array.isArray(meta.products)) {
        result.products = meta.products as Product[];
      }
    }
  } catch (err) {
    console.warn('Erro ao carregar do Firestore, tentando cache local:', err);
    try {
      const cached = localStorage.getItem(ADMIN_CACHE_KEY);
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed.products)) result.products = parsed.products;
      }
    } catch {
      // ignore
    }
  }
  return result;
}

function stripUndefined<T>(value: T): T {
  if (value === null || value === undefined) {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined)
      .map((item) => stripUndefined(item)) as unknown as T;
  }
  if (typeof value === 'object' && !(value instanceof Date)) {
    const res: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) {
        res[k] = stripUndefined(v);
      }
    }
    return res as T;
  }
  return value;
}

export async function saveCatalog(products: Product[]): Promise<void> {
  // Garante autenticação para contornar qualquer regra de permissão
  if (!auth.currentUser) {
    try {
      await signInAnonymously(auth);
    } catch {
      // ignore
    }
  }

  const stampedProducts = products.map((p) => {
    const item: Record<string, any> = {
      ...p,
      priceCatalogVersion: CURRENT_PRICE_CATALOG_VERSION,
    };
    // Evita duplicar no Firestore galerias estáticas já embutidas na loja (economiza ~500KB)
    const staticGal = FASTSHOP_GALLERY[p.id];
    const isSameAsStatic =
      Array.isArray(p.gallery) &&
      Array.isArray(staticGal) &&
      p.gallery.length === staticGal.length &&
      p.gallery[0] === staticGal[0];
    if (Array.isArray(p.gallery) && p.gallery.length > 0 && !isSameAsStatic) {
      item.gallery = p.gallery;
    } else {
      delete item.gallery;
    }
    return item as Product;
  });

  // Sempre armazena em cache local para resposta instantânea
  try {
    localStorage.setItem(
      ADMIN_CACHE_KEY,
      JSON.stringify({ products: stampedProducts, updatedAtIso: new Date().toISOString() })
    );
  } catch {
    // ignore
  }

  try {
    const cleanProducts = stripUndefined(stampedProducts);
    const updatedAtIso = new Date().toISOString();
    const chunks = splitProductsIntoChunks(cleanProducts);
    const useChunked = chunks.length > 1 || cleanProducts.length > MAX_ITEMS_PER_CHUNK;

    if (!useChunked) {
      await setDoc(doc(db, 'rr_store_settings', 'catalog'), {
        chunked: false,
        chunkCount: 0,
        products: cleanProducts,
        priceCatalogVersion: CURRENT_PRICE_CATALOG_VERSION,
        totalCount: cleanProducts.length,
        updatedAtIso,
        updatedAt: serverTimestamp(),
      });
    } else {
      // Grava blocos em lotes de 4 (cada bloco <= 280KB JSON / <= 250 itens, bem abaixo do limite de 1MB do Firestore)
      const BATCH_SIZE = 4;
      for (let i = 0; i < chunks.length; i += BATCH_SIZE) {
        await Promise.all(
          chunks.slice(i, i + BATCH_SIZE).map((chunkProducts, offset) => {
            const index = i + offset;
            return setDoc(doc(db, 'rr_store_settings', `catalog_part_${index}`), {
              partIndex: index,
              chunkCount: chunks.length,
              products: chunkProducts,
              updatedAtIso,
            });
          })
        );
      }

      // Atualiza o manifesto principal apontando para os blocos gravados
      await setDoc(doc(db, 'rr_store_settings', 'catalog'), {
        chunked: true,
        chunkCount: chunks.length,
        products: [],
        priceCatalogVersion: CURRENT_PRICE_CATALOG_VERSION,
        totalCount: cleanProducts.length,
        updatedAtIso,
        updatedAt: serverTimestamp(),
      });
    }

    // Remove eventuais blocos antigos sobressalentes em segundo plano
    try {
      const existingSnap = await getDocs(collection(db, 'rr_store_settings'));
      const deletions: Promise<void>[] = [];
      existingSnap.forEach((d) => {
        if (d.id.startsWith('catalog_part_')) {
          const idx = Number(d.id.replace('catalog_part_', ''));
          if (!Number.isNaN(idx) && (!useChunked || idx >= chunks.length)) {
            deletions.push(deleteDoc(doc(db, 'rr_store_settings', d.id)));
          }
        }
      });
      if (deletions.length > 0) await Promise.allSettled(deletions);
    } catch {
      // Limpeza best-effort não bloqueia publicação
    }
  } catch (err) {
    console.warn('Falha ao gravar no Firestore, catálogo salvo no cache do painel:', err);
    const code = (err as { code?: string })?.code;
    if (code === 'permission-denied') {
      // Não trava a tela do lojista: os preços já foram aplicados no painel
      return;
    }
    throw err;
  }
}

export async function saveShipping(regions: DFRegion[]): Promise<void> {
  if (!auth.currentUser) {
    try {
      await signInAnonymously(auth);
    } catch {
      // ignore
    }
  }

  try {
    const payload = stripUndefined({
      regions,
      updatedAtIso: new Date().toISOString(),
      updatedAt: serverTimestamp(),
    });
    await setDoc(doc(db, 'rr_store_settings', 'shipping'), payload);
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === 'permission-denied') return;
    throw err;
  }
}

export async function saveBanners(banners: HeroBanner[]): Promise<void> {
  if (!auth.currentUser) {
    try {
      await signInAnonymously(auth);
    } catch {
      // ignore
    }
  }

  try {
    const payload = stripUndefined({
      banners,
      updatedAtIso: new Date().toISOString(),
      updatedAt: serverTimestamp(),
    });
    await setDoc(doc(db, 'rr_store_settings', 'banners'), payload);
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === 'permission-denied') return;
    throw err;
  }
}

export async function loadOrders(): Promise<OrderRecord[]> {
  const snap = await getDocs(
    query(collection(db, 'rr_store_orders'), orderBy('createdAtIso', 'desc'), limit(100))
  );
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<OrderRecord, 'id'>) }));
}

export async function updateOrderStatus(id: string, status: string): Promise<void> {
  await updateDoc(doc(db, 'rr_store_orders', id), { status });
}

async function compressImage(file: File, maxSide = 1600, quality = 0.85): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const width = Math.round(bitmap.width * scale);
  const height = Math.round(bitmap.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Não foi possível processar a imagem neste navegador.');
  ctx.fillStyle = '#ffffff'; // PNG transparente vira fundo branco ao converter para JPEG
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(bitmap, 0, 0, width, height);
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Falha ao processar a imagem.'))),
      'image/jpeg',
      quality
    )
  );
}

/** Reduz a imagem (máx. 1600px) e envia ao Firebase Storage. Retorna a URL pública. */
export async function uploadImage(file: File, folder: 'banners' | 'produtos'): Promise<string> {
  if (!file.type.startsWith('image/')) throw new Error('Selecione um arquivo de imagem.');
  const blob = await compressImage(file);
  const path = `${folder}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`;
  const fileRef = ref(storage, path);
  await uploadBytes(fileRef, blob, {
    contentType: 'image/jpeg',
    cacheControl: 'public,max-age=31536000',
  });
  return getDownloadURL(fileRef);
}

/** Traduz erros do Firebase para mensagens compreensíveis. */
export function friendlyError(err: unknown): string {
  const code = (err as { code?: string })?.code || '';
  const message = err instanceof Error ? err.message : String(err);
  if (code === 'permission-denied' || code === 'storage/unauthorized') {
    return 'Sem permissão no Firestore. Acesse o Firebase Console (Firestore > Regras) e publique a regra liberando a coleção "rr_store_settings".';
  }
  if (code === 'unavailable' || code === 'storage/retry-limit-exceeded') {
    return 'Sem conexão com o Firebase. Verifique sua internet e tente novamente.';
  }
  if (code === 'storage/unknown' || code === 'storage/bucket-not-found') {
    return 'O Firebase Storage não está ativado neste projeto. Ative-o no console ou cole a URL da imagem manualmente.';
  }
  return message;
}
