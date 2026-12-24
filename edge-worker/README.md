# MAXXENDATA Edge Worker (Cloudflare Workers + D1)

Permanent free-tier, global edge companion API for **MAXXENDATA** (`Android` + `PC`).

## Architecture (Zero-Knowledge)
- **Cloudflare Workers + D1 (`maxxendata-vault-db`, APAC):** Sub-20ms timeline sync, dedup checks, delete tombstones, AI metadata sync, and cross-device customization profile sync.
- **Hugging Face S3 Bucket (`Manya26911/MAXXENDATA`):** Encrypted `.mxd` blobs & `.thumb.mxd` thumbnails stay in your HF Bucket. Optional SigV4 streaming proxy is automatically enabled if you bind `HF_ENDPOINT`, `HF_BUCKET`, `HF_PREFIX`, `HF_REGION`, `HF_ACCESS_KEY`, and `HF_SECRET_KEY` as Worker secrets.
- **Windows PC (`D:\MAXXENDATA`):** Local master vault, `ffmpeg` video keyframe sampling & MP4 highlight reel rendering.
- **Zero-Knowledge:** Master Passphrase / Master Key NEVER touch Cloudflare.

## Endpoints
- `GET /api/health` (public health & mode metadata)
- `POST /api/check-dedup` (Bearer `COMPANION_TOKEN`)
- `GET /api/upload/status?dedupId=...` (Bearer)
- `GET /api/companion/timeline?since=...` (Bearer, `ETag`/`304`)
- `POST /api/companion/items/upsert` (Bearer, batch upsert metadata into D1)
- `POST /api/companion/ai-sync` (Bearer)
- `DELETE /api/companion/media/:dedupId` (Bearer)
- `POST /api/companion/delete-batch` (Bearer)
- `GET /api/companion/profile` & `PUT /api/companion/profile` (Bearer)
- `GET /api/blobs/:dedupId` & `GET /api/thumbs/:dedupId` (Bearer, streams encrypted bytes from HF S3 when `HF_*` secrets are bound)

## Secrets (never commit values)
Set via Cloudflare dashboard or `npx wrangler secret put <NAME> --name maxxendata-edge`:
- `COMPANION_TOKEN` (required)
- `HF_ENDPOINT` (optional, e.g. `https://Manya26911.s3.hf.co`)
- `HF_BUCKET` (optional)
- `HF_PREFIX` (optional, e.g. `maxxendata`)
- `HF_REGION` (optional, default `us-east-1`)
- `HF_ACCESS_KEY` (optional)
- `HF_SECRET_KEY` (optional)
