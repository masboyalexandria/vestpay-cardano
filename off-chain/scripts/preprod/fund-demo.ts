import { MeshWallet, KoiosProvider, MeshTxBuilder } from "@meshsdk/core";
import * as fs from "node:fs";

const target = process.argv[2];
const ada = Number(process.argv[3] ?? "100");
if (!target) throw new Error("usage: fund-demo.ts <addr> [ada]");
const mnemonic = fs.readFileSync("/home/hatch/workspace/cardano-devx/ops-wallet.txt", "utf8").trim().split(/\s+/);
const provider = new KoiosProvider("preprod");
const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words: mnemonic } });
await wallet.init();
const utxos = await wallet.getUtxos();
const builder = new MeshTxBuilder({ fetcher: provider, submitter: provider });
const unsigned = await builder
  .txOut(target, [{ unit: "lovelace", quantity: String(ada * 1_000_000) }])
  .changeAddress(await wallet.getChangeAddress())
  .selectUtxosFrom(utxos)
  .complete();
const signed = await wallet.signTx(unsigned);
const hash = await wallet.submitTx(signed);
console.log("funded", ada, "tADA to", target, "tx", hash);
