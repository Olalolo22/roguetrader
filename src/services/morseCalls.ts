/**
 * Walrus side of RogueTrader: each call is one Morse entry in the "calls"
 * collection, with two public versions:
 *   version 0  the verdict (written before the user sees it)
 *   version 1  the grade   (appended after the window closes)
 *
 * Writes are server-only (SERVER_SUI_PRIVATE_KEY holds a PublisherCap issued
 * by the publication owner). Reads work anywhere and go through the Walrus
 * aggregator, as tested in spikes/morse.
 */

import {
  addEntryFromBytes,
  DefaultWalrusWriteAdapter,
  HttpAggregatorReadAdapter,
  KeypairAdapter,
  morseConfig,
  publishDirect,
  RpcPublicationReader
} from '@arcadiasystems/morse-sdk';
import type { Entry, PublicationId, PublisherCapId } from '@arcadiasystems/morse-sdk';
import { SuiGrpcClient } from '@mysten/sui/grpc';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';

import type { Grade, Verdict } from './callRecord.ts';
import { readEnv } from './env.ts';
import { recordBytes, sha256Hex } from './callRecord.ts';

export const MORSE_NETWORK = 'testnet' as const;
export const CALLS_COLLECTION = 'calls';
const CONTENT_TYPE = 'application/json';
// Testnet epochs are 1 day. 30 keeps the track record readable for a month.
const UPLOAD = { epochs: 30, deletable: true } as const;

export class MorseCallsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MorseCallsError';
  }
}

function env(name: string): string {
  const v = readEnv(name);
  if (!v) throw new MorseCallsError(`${name} is not set`);
  return v;
}

function describe(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

// ------------------------------------------------------------------ reads

export interface MorseReadContext {
  config: ReturnType<typeof morseConfig>;
  reader: RpcPublicationReader;
  aggregator: HttpAggregatorReadAdapter;
  publicationId: PublicationId;
}

export function morseReadContext(): MorseReadContext {
  const config = morseConfig({ network: MORSE_NETWORK });
  const client = new SuiGrpcClient({ network: MORSE_NETWORK, baseUrl: config.rpcUrl });
  return {
    config,
    reader: RpcPublicationReader.fromMorseConfig(config, client),
    aggregator: HttpAggregatorReadAdapter.fromMorseConfig(config, client),
    publicationId: env('MORSE_PUBLICATION_ID') as PublicationId
  };
}

export interface StoredCall {
  entryId: number;
  verdict: Verdict;
  verdictSha256: string;
  grade: Grade | null;
  gradeSha256: string | null;
  /** More than two versions would mean someone appended extra data. Shown on the verify page. */
  versionCount: number;
}

async function readJson<T>(ctx: MorseReadContext, entry: Entry, index: number): Promise<{ value: T; sha: string }> {
  const rev = entry.revisions[index];
  if (!rev) throw new MorseCallsError(`entry ${entry.id} has no version ${index}`);
  if (rev.encrypted) throw new MorseCallsError(`entry ${entry.id} version ${index} is encrypted`);
  const bytes = await ctx.aggregator.readBlobRef(rev.blobRef);
  const sha = await sha256Hex(bytes);
  try {
    return { value: JSON.parse(new TextDecoder().decode(bytes)) as T, sha };
  } catch {
    throw new MorseCallsError(`entry ${entry.id} version ${index} is not valid JSON`);
  }
}

export async function readStoredCall(ctx: MorseReadContext, entryId: number): Promise<StoredCall> {
  let entry: Entry;
  try {
    entry = await ctx.reader.getEntry(ctx.publicationId, CALLS_COLLECTION, entryId);
  } catch (err) {
    throw new MorseCallsError(`could not read Morse entry ${entryId}: ${describe(err)}`);
  }
  const v = await readJson<Verdict>(ctx, entry, 0);
  if (v.value?.kind !== 'roguetrader.verdict') {
    throw new MorseCallsError(`entry ${entryId} version 0 is not a RogueTrader verdict`);
  }
  let grade: Grade | null = null;
  let gradeSha: string | null = null;
  if (entry.revisions.length > 1) {
    const g = await readJson<Grade>(ctx, entry, 1);
    if (g.value?.kind !== 'roguetrader.grade') {
      throw new MorseCallsError(`entry ${entryId} version 1 is not a RogueTrader grade`);
    }
    grade = g.value;
    gradeSha = g.sha;
  }
  return {
    entryId,
    verdict: v.value,
    verdictSha256: v.sha,
    grade,
    gradeSha256: gradeSha,
    versionCount: entry.revisions.length
  };
}

/** Every entry ID in the calls collection, oldest first (listEntries is not time-ordered). */
export async function listCallEntryIds(ctx: MorseReadContext): Promise<number[]> {
  const ids: number[] = [];
  for await (const entry of ctx.reader.scanEntries(ctx.publicationId, CALLS_COLLECTION)) {
    ids.push(Number(entry.id));
  }
  return ids.sort((a, b) => a - b);
}

// ------------------------------------------------------------------ server writes

export interface MorseWriter {
  writeVerdict(verdict: Verdict): Promise<{ entryId: number; sha256: string; suiDigest: string }>;
  appendGrade(entryId: number, grade: Grade): Promise<{ sha256: string; suiDigest: string }>;
}

export function morseServerWriter(): MorseWriter {
  const config = morseConfig({ network: MORSE_NETWORK });
  const client = new SuiGrpcClient({ network: MORSE_NETWORK, baseUrl: config.rpcUrl });

  let keypair: Ed25519Keypair;
  try {
    keypair = Ed25519Keypair.fromSecretKey(env('SERVER_SUI_PRIVATE_KEY'));
  } catch (err) {
    if (err instanceof MorseCallsError) throw err;
    throw new MorseCallsError(`SERVER_SUI_PRIVATE_KEY is not a valid Ed25519 key: ${describe(err)}`);
  }
  const adapter = new KeypairAdapter(keypair, client);
  const relay = readEnv('WALRUS_UPLOAD_RELAY');
  const walrus = DefaultWalrusWriteAdapter.fromConfig(
    relay
      ? {
          network: MORSE_NETWORK,
          suiClient: client,
          uploadRelay: {
            host: relay === '1' ? `https://upload-relay.${MORSE_NETWORK}.walrus.space` : relay,
            sendTip: { max: 10_000_000 }
          }
        }
      : { network: MORSE_NETWORK, suiClient: client },
    keypair
  );
  const publicationId = env('MORSE_PUBLICATION_ID') as PublicationId;
  const publisherCapId = env('MORSE_PUBLISHER_CAP_ID') as PublisherCapId;

  return {
    async writeVerdict(verdict) {
      const bytes = recordBytes(verdict);
      try {
        const res = await addEntryFromBytes(adapter, config, {
          walrus,
          publicationId,
          publisherCapId,
          collectionName: CALLS_COLLECTION,
          name: verdict.callId,
          bytes,
          contentType: CONTENT_TYPE,
          upload: UPLOAD
        });
        return { entryId: Number(res.entryId), sha256: await sha256Hex(bytes), suiDigest: res.digest };
      } catch (err) {
        throw new MorseCallsError(`verdict write failed: ${describe(err)}`);
      }
    },

    async appendGrade(entryId, grade) {
      const bytes = recordBytes(grade);
      try {
        const blob = await walrus.uploadBlob(bytes, UPLOAD);
        const res = await publishDirect(adapter, config, {
          publicationId,
          publisherCapId,
          collectionName: CALLS_COLLECTION,
          entryId,
          blobObjectId: blob.blobObjectId,
          contentType: CONTENT_TYPE
        });
        return { sha256: await sha256Hex(bytes), suiDigest: res.digest };
      } catch (err) {
        throw new MorseCallsError(`grade write failed for entry ${entryId}: ${describe(err)}`);
      }
    }
  };
}
