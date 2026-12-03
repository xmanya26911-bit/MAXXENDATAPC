import fs from 'fs';
import type { ScrubberReport, ScrubberReportItem } from '../types/vault';
import { computeSha256File } from './crypto';
import { safeResolveInside } from './paths';
import { VaultStore } from './store';

export async function runBitRotScrubber(store: VaultStore): Promise<ScrubberReport> {
  const db = store.getDatabase();
  const results: ScrubberReportItem[] = [];
  let verifiedCount = 0;
  let corruptedCount = 0;
  let missingCount = 0;

  const now = Date.now();

  for (const item of db.items) {
    const fullPath = safeResolveInside(store.rootDir, item.blobPath);
    if (!fs.existsSync(fullPath)) {
      item.integrityStatus = 'missing';
      item.pcSynced = false;
      item.lastVerifiedAt = now;
      missingCount++;
      results.push({
        id: item.id,
        filename: item.filename,
        blobPath: item.blobPath,
        expectedSha256: item.blobSha256,
        actualSha256: null,
        status: 'missing',
        hfSynced: item.hfSynced,
      });
      continue;
    }

    const actualSha = await computeSha256File(fullPath);
    if (actualSha === item.blobSha256) {
      item.integrityStatus = 'verified';
      item.pcSynced = true;
      item.lastVerifiedAt = now;
      verifiedCount++;
      results.push({
        id: item.id,
        filename: item.filename,
        blobPath: item.blobPath,
        expectedSha256: item.blobSha256,
        actualSha256: actualSha,
        status: 'verified',
        hfSynced: item.hfSynced,
      });
    } else {
      item.integrityStatus = 'corrupted';
      item.lastVerifiedAt = now;
      corruptedCount++;
      results.push({
        id: item.id,
        filename: item.filename,
        blobPath: item.blobPath,
        expectedSha256: item.blobSha256,
        actualSha256: actualSha,
        status: 'corrupted',
        hfSynced: item.hfSynced,
      });
    }
  }

  store.saveDatabase(db);

  return {
    scannedAt: now,
    totalChecked: results.length,
    verifiedCount,
    corruptedCount,
    missingCount,
    results,
  };
}
