import { NextResponse } from 'next/server';
import { ADMIN_BUILD_VERSION } from '../../../lib/data';

export const dynamic = 'force-dynamic';

export async function GET() {
  return NextResponse.json(
    { version: ADMIN_BUILD_VERSION },
    { headers: { 'Cache-Control': 'no-store, max-age=0' } }
  );
}
