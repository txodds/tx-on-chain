// Demonstrate direct fixture booking with mainnet USDC

// Run script
// TOKEN_MINT_ADDRESS=Zhw9TVKp68a1QrftncMSd6ELXKDtpVMNuMGr1jNwdeL ANCHOR_PROVIDER_URL="https://api.mainnet-beta.solana.com" ANCHOR_WALLET="_keys/testuser-wallet.json" ts-node examples/mainnet/scripts/book_fixture_usdc.ts

import TxoracleJson from "../idl/txoracle.json";
import * as config from "../common/config";
import * as users from "../common/users";
import * as utils from "../common/utils";
import axios from "axios";
import { createHash } from "crypto";
import {
  address,
  assertIsTransactionWithBlockhashLifetime,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  sendAndConfirmTransactionFactory,
  getProgramDerivedAddress,
  getUtf8Encoder,
  getAddressEncoder,
  getBase64Encoder,
  AccountRole,
  pipe,
  createTransactionMessage,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions,
  signTransactionMessageWithSigners,
  getStructEncoder,
  getU32Encoder,
  getSignatureFromTransaction,
  type Address,
  type Instruction,
  type ReadonlyUint8Array,
} from "@solana/kit";
import { Ed25519Program } from "@solana/web3.js";

interface FixtureScheduleEntry {
  FixtureId: number;
  GameState: string;
  Competition: string;
}

interface BookFixtureUsdcQuoteResponse {
  payload: {
    user: string;
    mint: string;
    fixtureId: number;
    price: number;
    ts: number;
    validity: number;
  };
  signature: string;
}

// Construct Ed25519 verification instruction
function createEd25519Ix(
  publicKey: ReadonlyUint8Array,
  message: ReadonlyUint8Array,
  signature: ReadonlyUint8Array
): Instruction {
  const ix = Ed25519Program.createInstructionWithPublicKey({
    publicKey: Buffer.from(publicKey),
    message: Buffer.from(message),
    signature: Buffer.from(signature),
  });

  // Map instruction to Solana kit format
  return {
    programAddress: address(ix.programId.toBase58()),
    data: new Uint8Array(ix.data),
  };
}

// Configure IDL encoders for USDC booking payload
const bookFixtureUsdcPayloadEncoder = utils.createIdlEncoder(
  TxoracleJson,
  "bookFixtureUsdcPayload"
);
const bookFixtureUsdcArgsEncoder = getStructEncoder([
  ["payload", bookFixtureUsdcPayloadEncoder],
]);

// Instantiate reusable encoders
const utf8Encoder = getUtf8Encoder();
const addressEncoder = getAddressEncoder();
const base64Encoder = getBase64Encoder();
const u32Encoder = getU32Encoder();

// Compute Anchor instruction discriminator
function getDiscriminator(name: string): Uint8Array {
  return createHash("sha256").update(name).digest().subarray(0, 8);
}

const BOOK_USDC_DISCRIMINATOR = getDiscriminator("global:book_fixture_usdc");

// Define program constants
const SYSVAR_INSTRUCTIONS_PUBKEY = address("Sysvar1nstructions1111111111111111111111111");
const ASSOCIATED_TOKEN_PROGRAM_ID = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const SYSTEM_PROGRAM_ID = address("11111111111111111111111111111111");
const TOKEN_PROGRAM_ID = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const MAINNET_USDC_MINT = address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");

// Resolve backend admin pubkey from environment or IDL constants
function resolveBackendAdminPubkey(): Address {
  if (process.env.BACKEND_ADMIN_PUBKEY) {
    return address(process.env.BACKEND_ADMIN_PUBKEY);
  }

  const constant = TxoracleJson.constants.find(
    (c) => c.name === "BACKEND_ADMIN_PUBKEY"
  );
  if (!constant?.value) {
    throw new Error("BACKEND_ADMIN_PUBKEY not found in IDL constants");
  }

  return address(String(constant.value).replace(/^"|"$/g, ""));
}

const BACKEND_ADMIN_PUBKEY = resolveBackendAdminPubkey();

// Derive classic SPL associated token account address
async function getSplAtaAddress(wallet: Address, mint: Address): Promise<Address> {
  const [ata] = await getProgramDerivedAddress({
    programAddress: ASSOCIATED_TOKEN_PROGRAM_ID,
    seeds: [
      addressEncoder.encode(wallet),
      addressEncoder.encode(TOKEN_PROGRAM_ID),
      addressEncoder.encode(mint),
    ],
  });
  return ata;
}

async function main() {
  const rpcUrl = process.env.ANCHOR_PROVIDER_URL || "https://api.mainnet-beta.solana.com";
  const wsUrl =
    process.env.ANCHOR_WS_URL ||
    rpcUrl.replace("https://", "wss://").replace("http://", "ws://");

  // Validate required environment variables
  const txlineMintAddress = process.env.TOKEN_MINT_ADDRESS;
  if (!txlineMintAddress) throw new Error("TOKEN_MINT_ADDRESS is not set");

  const walletPath = process.env.ANCHOR_WALLET;
  if (!walletPath) throw new Error("ANCHOR_WALLET is not set");

  if (!TxoracleJson.address) throw new Error("Program address not found in IDL");

  // Initialize network clients
  const rpc = createSolanaRpc(rpcUrl);
  const rpcSubscriptions = createSolanaRpcSubscriptions(wsUrl);
  const sendAndConfirm = sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions });

  const programId = address(TxoracleJson.address);
  const txlineMint = address(txlineMintAddress);

  console.log("RPC URL:", rpcUrl);
  console.log("Program ID:", programId);
  console.log("TXLINE Mint (subscription):", txlineMint);
  console.log("USDC Mint (booking):", MAINNET_USDC_MINT);
  console.log("Backend Admin Pubkey:", BACKEND_ADMIN_PUBKEY);
  console.log("Token Program:", TOKEN_PROGRAM_ID);

  const name = "Trader A";

  // Authenticate and subscribe using TXLINE mint
  const user = await users.setupUser(
    name,
    walletPath,
    txlineMint,
    rpc,
    programId,
    1,
    4,
    []
  );

  console.log("API Token:", users.authState.apiToken);

  try {
    // Resolve target fixture from environment or mainnet schedule
    let targetFixtureId: number;
    if (process.env.FIXTURE_ID) {
      targetFixtureId = Number(process.env.FIXTURE_ID);
      if (!Number.isInteger(targetFixtureId) || targetFixtureId < 0) {
        throw new Error(`Invalid FIXTURE_ID: ${process.env.FIXTURE_ID}`);
      }
    } else {
      console.log(`\n[${name}] Fetching fixture schedule...`);
      const scheduleUrl = `${config.API_BASE_URL}/fixtures-schedule`;
      const { data: schedule } = await users.apiClient.get<FixtureScheduleEntry[]>(
        scheduleUrl,
        { userName: name } as any
      );
      console.log(`[${name}] Schedule:`);
      console.dir(schedule, { depth: null, maxArrayLength: null });

      if (schedule.length === 0) {
        throw new Error("No bookable fixtures returned by /fixtures-schedule");
      }
      targetFixtureId = schedule[0].FixtureId;
    }

    console.log(`[${name}] Target fixture: ${targetFixtureId}`);

    // Derive program addresses
    const [usdcTreasuryPda] = await getProgramDerivedAddress({
      programAddress: programId,
      seeds: [utf8Encoder.encode("usdc_treasury")],
    });

    const fixtureIdBytes = u32Encoder.encode(targetFixtureId);
    const [fixtureTicketPda] = await getProgramDerivedAddress({
      programAddress: programId,
      seeds: [
        utf8Encoder.encode("fixture_ticket"),
        addressEncoder.encode(user.user.address),
        fixtureIdBytes,
      ],
    });

    const userUsdcAccount = await getSplAtaAddress(user.user.address, MAINNET_USDC_MINT);
    const usdcTreasuryVault = await getSplAtaAddress(usdcTreasuryPda, MAINNET_USDC_MINT);

    // Ensure mainnet USDC treasury vault is initialized
    const { value: treasuryVaultInfo } = await rpc.getAccountInfo(usdcTreasuryVault).send();
    if (!treasuryVaultInfo) {
      throw new Error(`Mainnet USDC treasury vault not initialized: ${usdcTreasuryVault}`);
    }

    // Exit early when fixture ticket already exists on-chain
    const { value: existingFixtureTicket } = await rpc.getAccountInfo(fixtureTicketPda).send();
    if (existingFixtureTicket) {
      console.log(`[${name}] Fixture ${targetFixtureId} already booked on-chain, ticket exists`);
      return;
    }

    // Fetch signed USDC booking quote
    console.log(`\n[${name}] Fetching USDC quote for fixture ${targetFixtureId}...`);
    const quoteUrl = `${config.API_BASE_URL}/quotes/book-fixture-usdc?fixtureId=${targetFixtureId}&pubkey=${user.user.address}`;
    const { data: quoteResponse } = await users.apiClient.get<BookFixtureUsdcQuoteResponse>(
      quoteUrl,
      { userName: name } as any
    );

    console.log(`[${name}] Quote received:`, quoteResponse.payload);

    // Verify quote mint matches mainnet Circle USDC
    if (quoteResponse.payload.mint !== MAINNET_USDC_MINT) {
      throw new Error(
        `Quote mint (${quoteResponse.payload.mint}) does not match mainnet USDC mint (${MAINNET_USDC_MINT})`
      );
    }

    // Format payload to match IDL field types
    const mappedQuotePayload = utils.formatPayloadToIdl(TxoracleJson, "bookFixtureUsdcPayload", {
      user: address(quoteResponse.payload.user),
      mint: address(quoteResponse.payload.mint),
      fixtureId: quoteResponse.payload.fixtureId,
      price: BigInt(quoteResponse.payload.price),
      ts: BigInt(quoteResponse.payload.ts),
      validity: BigInt(quoteResponse.payload.validity),
    });

    // Serialize payload and construct Ed25519 verification instruction
    const serializedQuotePayload = bookFixtureUsdcPayloadEncoder.encode(mappedQuotePayload);
    const quotePayloadHash = createHash("sha256")
      .update(new Uint8Array(serializedQuotePayload))
      .digest();
    const quoteSignatureBuffer = base64Encoder.encode(quoteResponse.signature);

    const bookEd25519Ix = createEd25519Ix(
      addressEncoder.encode(BACKEND_ADMIN_PUBKEY),
      quotePayloadHash,
      quoteSignatureBuffer
    );

    // Encode book_fixture_usdc instruction data
    const bookArgsData = bookFixtureUsdcArgsEncoder.encode({ payload: mappedQuotePayload });
    const bookData = new Uint8Array(8 + bookArgsData.length);
    bookData.set(BOOK_USDC_DISCRIMINATOR, 0);
    bookData.set(bookArgsData, 8);

    const bookFixtureUsdcInstruction: Instruction = {
      programAddress: programId,
      accounts: [
        { address: user.user.address, role: AccountRole.WRITABLE_SIGNER },
        { address: fixtureTicketPda, role: AccountRole.WRITABLE },
        { address: MAINNET_USDC_MINT, role: AccountRole.READONLY },
        { address: userUsdcAccount, role: AccountRole.WRITABLE },
        { address: usdcTreasuryVault, role: AccountRole.WRITABLE },
        { address: usdcTreasuryPda, role: AccountRole.READONLY },
        { address: SYSVAR_INSTRUCTIONS_PUBKEY, role: AccountRole.READONLY },
        { address: TOKEN_PROGRAM_ID, role: AccountRole.READONLY },
        { address: SYSTEM_PROGRAM_ID, role: AccountRole.READONLY },
      ],
      data: bookData,
    };

    // Build and submit transaction
    console.log(`\n[${name}] Submitting USDC fixture booking transaction...`);
    const { value: latestBlockhash } = await rpc.getLatestBlockhash().send();

    const bookTxMessage = pipe(
      createTransactionMessage({ version: "legacy" }),
      (m) => setTransactionMessageFeePayerSigner(user.user, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, m),
      (m) => appendTransactionMessageInstructions([bookEd25519Ix, bookFixtureUsdcInstruction], m)
    );

    const signedTx = await signTransactionMessageWithSigners(bookTxMessage);
    assertIsTransactionWithBlockhashLifetime(signedTx);
    const bookTxSig = getSignatureFromTransaction(signedTx);
    await sendAndConfirm(signedTx, { commitment: "confirmed" });

    console.log(
      `[${name}] Successfully booked fixture ${targetFixtureId} for ${quoteResponse.payload.price} raw USDC (TX: ${bookTxSig})`
    );
    console.log(`View on Explorer: https://explorer.solana.com/tx/${bookTxSig}`);
  } catch (error: any) {
    if (axios.isAxiosError(error)) {
      console.error("API Request Failed:", error.response?.status, error.response?.data || error.message);
    } else {
      // Print Solana simulation logs when available
      const logs = error?.context?.logs ?? error?.cause?.context?.logs;
      if (Array.isArray(logs) && logs.length > 0) {
        console.error("Program Error Logs:\n" + logs.join("\n"));
      } else {
        console.error("Execution Error:", error);
      }
    }
    process.exit(1);
  }
}

main().then(() => process.exit(0));