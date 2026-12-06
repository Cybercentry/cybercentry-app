import { NextResponse } from "next/server"
// Browser payment entry: getPaymentStatus is just viem RPC calls (runtime-
// agnostic, works in Node) and avoids the node entry's @x402/evm/CDP subscription
// code we don't use.
import { getPaymentStatus } from "@base-org/account/payment/browser"
import { createPublicClient, http } from "viem"
import { base, baseSepolia } from "viem/chains"
import { siweFieldsOk } from "@/lib/free-scan-siwe"
import {
  PAY_AMOUNT,
  TREASURY,
  PAY_TESTNET,
} from "@/lib/payments"
import { claimPayment, claimFreeScan, setPayer, takePayer } from "@/lib/replay-store"
import { reportRiskLevel } from "@/lib/cbtv"
import { notifyHighRisk } from "@/lib/notify"

// Node runtime: getPaymentStatus makes RPC calls, and the CBTV key must never
// reach the edge/client.
export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// SERVER-ONLY secrets — no NEXT_PUBLIC_ prefix, so Next never ships them to the
// browser. The whole point of this route is to hold the CBTV key server-side.
// Strip any trailing slash so `${CBTV_API_URL}/verify-b20` never doubles up.
const CBTV_API_URL = (process.env.CBTV_API_URL ?? "").replace(/\/+$/, "")
const CBTV_API_KEY = process.env.CBTV_API_KEY ?? ""

// The SDK's default public bundler is unreliable on Base mainnet (rate limits →
// "Invalid response" / "not_found"). Point payment verification at a dedicated
// bundler (e.g. a CDP Base RPC) when provided.
const BUNDLER_URL = process.env.PAY_BUNDLER_URL || undefined

// Full JSON-RPC endpoint for reading tx receipts (sendCalls path). A CDP Base
// RPC serves both eth_ and bundler methods, so PAY_BUNDLER_URL usually works;
// PAY_RPC_URL overrides if the bundler endpoint is bundler-only.
const RPC_URL = process.env.PAY_RPC_URL || process.env.PAY_BUNDLER_URL || undefined

const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/
const TX_RE = /^0x[a-fA-F0-9]{64}$/
const CHAINS = new Set(["base", "base-sepolia"])

// USDC contracts + the ERC-20 Transfer topic, for verifying a sendCalls payment
// directly from its on-chain receipt.
const USDC: Record<string, string> = {
  base: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  "base-sepolia": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
}
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
// $1.00 USDC = 1_000_000 (6 decimals). Matches PAY_AMOUNT.
const MIN_UNITS = BigInt(1_000_000)

// Verify a wallet signature over the free-scan message. Uses a public client so
// it validates BOTH EOAs (ECDSA) and smart wallets (EIP-1271 / ERC-6492) — the
// Base App wallet is a smart wallet, so plain recovery isn't enough. Never throws.
async function verifyFreeSignature(
  wallet: `0x${string}`,
  signature: `0x${string}`,
  chain: string,
  message: string,
): Promise<boolean> {
  const rpc = chain === "base-sepolia" ? "https://sepolia.base.org" : RPC_URL || "https://mainnet.base.org"
  const client = createPublicClient({ chain: chain === "base-sepolia" ? baseSepolia : base, transport: http(rpc) })
  try {
    return await client.verifyMessage({ address: wallet, message, signature })
  } catch (err) {
    console.error("[verify] free-scan signature check threw:", err instanceof Error ? err.message : err)
    return false
  }
}

function bad(status: number, error: string) {
  return NextResponse.json({ error }, { status })
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// Verify the Base Pay payment against the on-chain USDC transfer. expectedPayment
// makes getPaymentStatus assert amount + recipient (and throw on mismatch), so a
// spoofed id / wrong amount / wrong recipient never passes. Retries for ~24s
// because the receipt can lag pay() resolving; logs the real error to the server
// (Railway logs) and returns it so the UI shows why.
async function verifyPayment(
  paymentId: string,
): Promise<{ ok: true; sender?: string } | { ok: false; msg: string }> {
  // Up to ~45s: mainnet userOp indexing can lag several seconds behind pay().
  const deadline = Date.now() + 45_000
  let last = "Payment could not be verified"
  let attempt = 0
  while (Date.now() < deadline) {
    attempt++
    try {
      const status = await getPaymentStatus({
        id: paymentId,
        expectedPayment: { amount: PAY_AMOUNT, recipient: TREASURY },
        testnet: PAY_TESTNET,
        ...(BUNDLER_URL ? { bundlerUrl: BUNDLER_URL } : {}),
      })
      if (status.status === "completed") return { ok: true, sender: status.sender }
      if (status.status === "failed") {
        const reason = status.reason ? `: ${status.reason}` : ""
        return { ok: false, msg: `Payment failed${reason}` }
      }
      // pending / not_found — the receipt isn't indexed yet; wait and retry.
      last = `Payment ${status.status}`
      console.warn(`[verify] payment ${paymentId} ${status.status} (attempt ${attempt})`)
    } catch (err) {
      last = err instanceof Error ? err.message : String(err)
      console.error(`[verify] getPaymentStatus threw (attempt ${attempt}, testnet=${PAY_TESTNET}):`, last)
    }
    await sleep(3000)
  }
  return { ok: false, msg: last }
}

async function rpc(method: string, params: unknown[]): Promise<unknown> {
  const res = await fetch(RPC_URL as string, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  })
  const j = (await res.json()) as { result?: unknown; error?: { message?: string } }
  if (j.error) throw new Error(j.error.message || "RPC error")
  return j.result
}

// Verify a sendCalls payment straight from its on-chain receipt: the tx must
// have succeeded and contain a USDC Transfer of >= $1 to the treasury. Trust is
// on-chain, not on the client — a spoofed / wrong-amount / wrong-recipient hash
// fails. Retries ~45s because the receipt can lag the wallet resolving.
/**
 * Minimum transactions a wallet must already have sent to claim a free scan.
 *
 * One free scan per wallet is only a limit if wallets are scarce, and they are
 * not: nine fresh addresses took nine free scans in 33 minutes on 2026-11-12,
 * two of them one second apart. A wallet that has never sent a transaction
 * costs nothing to create, so requiring some history is what actually makes
 * the limit bite.
 *
 * It is a blunt filter and it does turn away a genuinely brand-new wallet.
 * That is the deliberate trade: a scan costs real provider spend, and the paid
 * path is still open to anyone.
 */
const FREE_SCAN_MIN_NONCE = Number(process.env.FREE_SCAN_MIN_NONCE ?? "1")

/**
 * Has this wallet ever sent a transaction on Base MAINNET?
 *
 * Mainnet deliberately, whatever chain is being scanned. The point of the
 * check is that history costs the farmer something, and a testnet nonce costs
 * nothing — faucet funds are free, so gating a base-sepolia scan on a
 * base-sepolia nonce would gate it on nothing at all.
 *
 * Fails CLOSED. Earlier this returned true on an RPC error so an outage could
 * not withdraw the free tier, which was wrong in a way worth spelling out: the
 * attacker here is the one burning the RPC quota, so "the provider is
 * struggling" is a state they can bring about, and failing open hands them the
 * gate exactly when they have pushed hard enough. A free scan is a privilege,
 * so when we cannot establish the wallet has history, the answer is no — the
 * paid path is unaffected and stays open.
 */
async function walletHasHistory(wallet: string): Promise<boolean> {
  if (FREE_SCAN_MIN_NONCE <= 0) return true
  if (!RPC_URL) return false
  try {
    const res = await fetch(RPC_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionCount", params: [wallet, "latest"] }),
      // Its own short deadline: this sits in front of a free scan, so it must
      // not hold a request open for as long as a paid verification may.
      signal: AbortSignal.timeout(5_000),
    })
    if (!res.ok) return false
    const j = (await res.json()) as { result?: string; error?: unknown }
    if (j.error || typeof j.result !== "string") return false
    const nonce = Number.parseInt(j.result, 16)
    return Number.isFinite(nonce) && nonce >= FREE_SCAN_MIN_NONCE
  } catch {
    return false
  }
}

async function verifyByTxHash(
  txHash: string,
  chain: string,
): Promise<{ ok: true; sender?: string } | { ok: false; msg: string }> {
  if (!RPC_URL) return { ok: false, msg: "Payment verification is not configured" }
  const usdc = USDC[chain]?.toLowerCase()
  if (!usdc || !TREASURY) return { ok: false, msg: "Payment verification is not configured" }
  const treasuryTopic = "0x" + TREASURY.toLowerCase().replace(/^0x/, "").padStart(64, "0")
  const deadline = Date.now() + 45_000
  let attempt = 0
  while (Date.now() < deadline) {
    attempt++
    try {
      const r = (await rpc("eth_getTransactionReceipt", [txHash])) as {
        status?: string
        logs?: { address: string; topics: string[]; data: string }[]
      } | null
      if (r) {
        if (r.status !== "0x1") return { ok: false, msg: "Payment transaction failed" }
        for (const log of r.logs ?? []) {
          if (
            log.address.toLowerCase() === usdc &&
            log.topics[0]?.toLowerCase() === TRANSFER_TOPIC &&
            log.topics[2]?.toLowerCase() === treasuryTopic &&
            BigInt(log.data) >= MIN_UNITS
          ) {
            return { ok: true, sender: "0x" + log.topics[1].slice(-40) }
          }
        }
        return { ok: false, msg: "No matching USDC payment in this transaction" }
      }
      // Not mined yet — wait and retry.
    } catch (err) {
      console.error(`[verify] eth_getTransactionReceipt threw (attempt ${attempt}):`, err instanceof Error ? err.message : err)
    }
    await sleep(3000)
  }
  return { ok: false, msg: "Payment not yet confirmed" }
}

// POST — verify the payment (pay() id or sendCalls tx hash), then kick off a scan.
export async function POST(request: Request) {
  if (!CBTV_API_URL || !CBTV_API_KEY) return bad(500, "Service not configured")

  let body: {
    address?: string
    chain?: string
    paymentId?: string
    txHash?: string
    freeSig?: { wallet?: string; message?: string; signature?: string }
    // "scan" (default) kicks off a full B20 verification. "quote-asset" settles
    // ONE address - a quote asset, a basket, a wrapper - and returns it
    // synchronously. Handled here rather than in its own route so it goes
    // through this exact payment gate: the alternative was extracting ~150
    // lines of payment verification into a shared lib, and money-handling code
    // is the last thing that should be moved for convenience.
    mode?: "scan" | "quote-asset"
  }
  try {
    body = await request.json()
  } catch {
    return bad(400, "Invalid JSON")
  }

  const address = (body.address ?? "").trim()
  const chain = (body.chain ?? "base").trim()
  const paymentId = (body.paymentId ?? "").trim()
  const txHash = (body.txHash ?? "").trim()
  const freeSig = body.freeSig
  const mode = body.mode === "quote-asset" ? "quote-asset" : "scan"

  if (!ADDRESS_RE.test(address)) return bad(400, "Enter a valid 0x… token address")
  if (!CHAINS.has(chain)) return bad(400, "Unsupported chain")

  // Authorize the scan one of three ways: a free-scan signature (once per wallet),
  // a sendCalls tx hash (receipt parse), or a pay() id (getPaymentStatus). claimId
  // is the single-use payment id to replay-guard; null for the free path, which is
  // already guarded per-wallet by claimFreeScan.
  let verified: { ok: true; sender?: string } | { ok: false; msg: string }
  let claimId: string | null = null
  if (freeSig?.wallet && freeSig?.signature) {
    const message = freeSig.message ?? ""
    if (!ADDRESS_RE.test(freeSig.wallet) || !message) return bad(400, "Invalid free-scan request")
    // SIWE only. No bare-constant fallback: accepting one would let an attacker
    // skip every domain/chain/freshness check simply by sending the old message,
    // which would defeat the binding entirely. A tab loaded before this deploy
    // fails once here and works on reload.
    if (!siweFieldsOk(message, freeSig.wallet, chain)) {
      return bad(400, "Free-scan request expired or not issued by this app")
    }
    const wallet = freeSig.wallet as `0x${string}`
    const sig = freeSig.signature as `0x${string}`
    if (!/^0x[0-9a-fA-F]+$/.test(sig)) return bad(400, "Invalid signature")
    if (!(await verifyFreeSignature(wallet, sig, chain, message))) {
      return bad(400, "Signature could not be verified")
    }
    // A wallet with no history is almost always one minted to farm this.
    // Checked before the claim so a rejected wallet does not burn its own slot.
    if (!(await walletHasHistory(wallet))) {
      return bad(
        402,
        "The free verification needs a wallet with some Base mainnet transaction history, " +
          "and this one has none we can confirm. Pay $1 USDC to scan.",
      )
    }
    // One free scan per wallet. Already used → 402 so the client falls back to paying.
    if (!(await claimFreeScan(wallet))) return bad(402, "Free verification already used")
    verified = { ok: true, sender: wallet }
  } else if (txHash) {
    if (!TX_RE.test(txHash)) return bad(400, "Invalid payment reference")
    verified = await verifyByTxHash(txHash, chain)
    claimId = txHash
  } else if (paymentId) {
    verified = await verifyPayment(paymentId)
    claimId = paymentId
  } else {
    return bad(402, "Payment required")
  }
  if (!verified.ok) return bad(402, verified.msg)

  // Replay-guard paid scans (Postgres, durable): first use → proceed; already used
  // → reject. Consumed before the CBTV kickoff so a failed kickoff can't re-use it.
  // Free scans skip this — they're already guarded per-wallet above.
  if (claimId && !(await claimPayment(claimId))) return bad(409, "This payment has already been used")

  // A quote-asset lookup is synchronous: a handful of eth_calls upstream, no
  // pool discovery and no round trips, so there is no job to poll. It is
  // charged the same as a scan because it passes the same gate; price it
  // separately here if that ever stops being the right call.
  if (mode === "quote-asset") {
    try {
      const res = await fetch(`${CBTV_API_URL}/verify-quote-asset`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": CBTV_API_KEY },
        body: JSON.stringify({ address, chain }),
        signal: AbortSignal.timeout(30_000),
      })
      const text = await res.text()
      if (!res.ok) {
        let detail = "Could not read that contract"
        try {
          const j = JSON.parse(text) as { detail?: string; error?: string }
          detail = j.detail ?? j.error ?? detail
        } catch {
          /* non-JSON upstream error; keep the generic message */
        }
        return bad(502, detail)
      }
      return NextResponse.json(JSON.parse(text))
    } catch {
      return bad(502, "Verification service is unreachable")
    }
  }

  // Kick off the async scan — no client waits on the connection, so it runs to
  // completion instead of shedding sections under the sync 60s limit.
  let job
  try {
    const res = await fetch(`${CBTV_API_URL}/verify-b20/async`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": CBTV_API_KEY },
      body: JSON.stringify({ address, chain }),
    })
    if (!res.ok) return bad(502, "Verification service is unavailable")
    job = await res.json()
  } catch {
    return bad(502, "Verification service is unreachable")
  }

  const jobId = job.job_id ?? job.jobId
  if (!jobId) return bad(502, "Verification service returned no job")
  // Remember who paid (durable, cross-replica), so a High-risk result can notify them.
  if (verified.sender) await setPayer(jobId, verified.sender)
  return NextResponse.json({ jobId })
}

// GET ?jobId=… — poll the CBTV report for that job. Proxies /report/{jobId} with
// the server-held key; the browser never sees it.
export async function GET(request: Request) {
  if (!CBTV_API_URL || !CBTV_API_KEY) return bad(500, "Service not configured")

  const jobId = new URL(request.url).searchParams.get("jobId")?.trim()
  if (!jobId || !/^[A-Za-z0-9._-]{1,128}$/.test(jobId)) return bad(400, "Invalid job id")

  let res: Response
  try {
    res = await fetch(`${CBTV_API_URL}/report/${encodeURIComponent(jobId)}`, {
      headers: { "x-api-key": CBTV_API_KEY },
    })
  } catch {
    return bad(502, "Verification service is unreachable")
  }

  // Still running. Pass through what upstream actually said rather than
  // flattening it: "queued" means the scan pool is saturated and no scan has
  // started yet, which is a different wait from "running", and upstream's
  // Retry-After reflects which one it is. Collapsing both to "running" left
  // the client unable to pace itself or to explain the delay to a user.
  if (res.status === 202) {
    let phase: "queued" | "running" = "running"
    try {
      const body = (await res.json()) as { status?: string }
      if (body?.status === "queued") phase = "queued"
    } catch {
      /* no or non-JSON body — the status code alone still means "wait" */
    }
    const retryAfter = Number(res.headers.get("retry-after")) || 3
    return NextResponse.json(
      { status: "running", phase, retryAfter },
      { headers: { "Retry-After": String(retryAfter) } },
    )
  }
  if (res.status === 404) return bad(404, "No such job")
  // Upstream answers 400 for an id that is not even job-shaped. Our own regex
  // is looser than theirs, so this is reachable with a well-formed-looking id
  // and used to surface as "Verification service error" — which reads like our
  // fault and tells the caller nothing about what to change.
  if (res.status === 400) return bad(400, "No such job")
  if (res.status === 502) return NextResponse.json({ status: "error", error: "The scan failed" })
  if (!res.ok) return bad(502, "Verification service error")

  const report = await res.json()
  // Notify the payer once if the result is High risk. takePayer consumes the
  // record (durable), so a repeated poll can't fire a duplicate notification.
  const wallet = await takePayer(jobId)
  if (wallet && reportRiskLevel(report) === "High") void notifyHighRisk(wallet, report)
  return NextResponse.json({ status: "done", report })
}
