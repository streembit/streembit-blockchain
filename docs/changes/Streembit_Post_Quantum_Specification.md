# Streembit: hybrid signature and address specification, with test vectors

Date: 5 December 2026
Status: approved on 5 December 2026. Nothing in the software has been changed.

## Scope

This document fixes the bytes: the scheme, the key formats, the key derivation, the two signatures, the address and the signature envelope, and it gives the test vectors an implementation must reproduce.

The test vectors are test data only. Nothing uses them at run time.

## 1. Decisions this document builds on

| Decision | Value |
|---|---|
| Scheme at launch | Hybrid: one secp256k1 signature and one ML-DSA-65 signature; both must verify |
| Who uses it | Every signer from genesis: accounts, the Accountable Node, validators |
| Shape of the change | Address and signature change together, as one release |
| ECDSA implementation | `@noble/curves`, unchanged |
| ML-DSA implementation | Node.js built-in (`node:crypto`, OpenSSL 3.5) |
| Targets | Node, CLI, desktop wallet (NW.js). The SDK no longer has to run in a browser |
| ML-DSA seed of a wallet | From the mnemonic, through a separate, fully hardened path |
| Mnemonic | 24 words only; 12 words are refused |
| Encoding | Base64 for the two large ML-DSA values (public key, signature); hexadecimal for everything else, as today |
| Address version | Two bytes, so that addresses keep starting with the letters `S` and `C`; the prefixes are `SB` and `CB` |
| Public key in the envelope | Always carried, as today |
| Public key stored outside the envelope | The object `{ publickey, scheme }`, never a joined string |
| Written form | One form for every key and signature, the form the SDK writes; verification rejects any other |
| ML-DSA context string | `streembit` |
| Contract address, contract statement | Layout as today, with the public key; only the hash and the key form change |
| Backward compatibility | None. The chain exists only on the development PC; nothing is imported or migrated |

## 2. Scheme

| Item | Value |
|---|---|
| Identifier | `secp256k1+ml-dsa-65` (ASCII, 19 bytes) |
| Component 1 | ECDSA on secp256k1 over SHA-256 |
| Component 2 | ML-DSA-65, FIPS 204, the pure variant (not HashML-DSA) |
| Order | Component 1 first, component 2 second, in every list |

- The identifier is a constant in `streembit-bc-types`.
- It is the only scheme accepted. Any other identifier is rejected.
- A later scheme is added as a new identifier with its own component list; nothing else in this document changes for it.

## 3. Keys

### 3.1 Formats

| Key | Bytes | Written as | Characters |
|---|---|---|---|
| secp256k1 private key | 32 | hexadecimal | 64 |
| secp256k1 public key, compressed | 33 | hexadecimal | 66 |
| ML-DSA-65 seed (the private key) | 32 | hexadecimal | 64 |
| ML-DSA-65 public key, raw FIPS 204 encoding | 1,952 | Base64 | 2,604 |

- Hexadecimal is lower-case, as today.
- Base64 is the standard alphabet with padding (RFC 4648, section 4), the form the SDK's `bytesToBase64` produces.
- Only the ML-DSA public key and the ML-DSA signature are Base64. They are the values whose size matters, and they would grow further with ML-DSA-87.

- **Hybrid private key:** the pair (secp256k1 private key, ML-DSA seed).
- **Hybrid public key:** the list `[secp256k1 public key, ML-DSA public key]`.
- The ML-DSA seed is the 32-byte input of FIPS 204 key generation. The expanded private key (4,032 bytes) is never stored; it is rebuilt from the seed.

### 3.2 Wallet derivation

| Step | Rule |
|---|---|
| Mnemonic | BIP39, English word list, 24 words (256 bits of entropy) |
| Seed | BIP39 seed, 64 bytes, optional passphrase, as today |
| secp256k1 key | BIP32 path `m/44'/19640701'/<account>'/0/<index>`, as today |
| ML-DSA seed | BIP32 path `m/44'/19640701'/<account>'/1'/<index>'`; the 32-byte private key of that node is the ML-DSA seed |

- The ML-DSA path is hardened at every level. Its value cannot be computed from the secp256k1 key of the same account, only from the mnemonic.
- The value at the ML-DSA path is never used as an elliptic-curve key.
- The wallet file format does not change: it stores the mnemonic.

### 3.3 Accountable Node and validators

- Each identity has two secrets: the secp256k1 private key and the ML-DSA seed, each 64 hexadecimal characters, each 32 bytes from the operating system's random source.
- The node configuration names the environment variable of each: `privkeyEnv` as today, and a second field for the ML-DSA seed.
- On the development PC the variables are `MLDSA_SEED_NODE_001`, `MLDSA_SEED_VALIDATOR_0001` and `MLDSA_SEED_VALIDATOR_0002`. A deployment chooses its own names.

## 4. Signatures

Both components sign the same data: the preimage bytes each structure defines today.

| Component | Rule | Signature form |
|---|---|---|
| ECDSA | SHA-256 of the data, low-S, hedged RFC 6979 nonce, as today; verification rejects a high-S signature | DER, about 70 to 72 bytes, hexadecimal |
| ML-DSA-65 | Signs the data bytes directly (no hash before), with the context string below; hedged signing | Raw FIPS 204 encoding, 3,309 bytes, Base64, 4,412 characters |

- **ML-DSA context string:** the 9 ASCII bytes of `streembit`. A signature made without it, or with another context, does not verify.
- ML-DSA signing is randomised: two signatures of the same data differ, and both verify.

### 4.1 Verification of a hybrid signature

A hybrid signature is valid only when all of these hold:

1. The scheme identifier is `secp256k1+ml-dsa-65`.
2. The public key list has exactly two entries: 66 hexadecimal characters, then 2,604 Base64 characters.
3. The signature list has exactly two entries: the ECDSA signature in hexadecimal, then 4,412 Base64 characters.
4. Every entry is in the written form of section 3.1: lower-case hexadecimal, and Base64 exactly as `bytesToBase64` produces it. An entry that does not encode back to the same text is rejected.
5. The ECDSA signature is low-S and verifies with the first key.
6. The ML-DSA signature verifies with the second key and the context string.

A signature with one component missing, or with only one component valid, is invalid.

The node, the CLI and the wallet write one form. Rules 4 and 5 make any other spelling of a valid key or signature invalid. Together with the two rules of section 5.2 on the signature list, a signed transaction has one form and so one transaction id.

## 5. Signature envelope

One structure wherever a signature appears. It replaces `TransactionSignature` in `streembit-bc-types`.

```json
{
  "publickey": ["<66 hex>", "<2,604 Base64>"],
  "scheme": "secp256k1+ml-dsa-65",
  "signature": ["<ECDSA DER hex>", "<4,412 Base64>"]
}
```

- `publickey` is always present, as today. Anyone holding the block can verify it without account state.
- The envelope is outside the signing preimage, as `signature` is today.
- Two envelopes are from the same signer when their `publickey` lists are equal. A transaction with two envelopes from the same signer is rejected, as a repeated public key is today.

### 5.1 Where it appears

| Structure | Today | New |
|---|---|---|
| Transaction | `signature: [{ publickey, signature }]` | `signature: [envelope]`, one per signer, at most 3 as today |
| Block creator approval | `{ creatorId, creatorPubKey, signature }` | `{ creatorId, publickey, scheme, signature }` |
| Set attestation | `attestorPubKey`, `signature` | `publickey`, `scheme`, `signature`; the other fields unchanged |
| Registered key (node and validator records) | 66-character string | `{ "publickey": [..], "scheme": ".." }` |
| Node identity in the configuration | `publicKey` string | the same object |
| Authorised signers of a pending multisig request | list of 66-character strings | list of the same object |
| Buyer key of a sale record, `attestedBy` of an identity record | 66-character string(s) | the same object |
| Multisig list request | `?signer=<66 hex>` | see 5.5 |
| Contract statement | public key is one of the fields | see 5.3 |
| Peer request | `X-SB-Signature: base64(ECDSA DER)` | see 5.4 |

### 5.2 Transaction id

- The transaction id rule is unchanged.
- The envelope is built with its fields in the order `publickey`, `scheme`, `signature`. The id hashes the signature list as written, and a received transaction always has its fields in that alphabetical order, so the builder and the receiver compute the same id.
- An envelope of a transaction has exactly the three fields `publickey`, `scheme` and `signature`. A transaction with an envelope that has any other field is rejected.
- Several envelopes are in ascending order of their public keys: by `publickey[0]`, then by `publickey[1]`, compared as the written text. The SDK writes that order whatever the order of the signers or of the collected signatures, and a transaction with its envelopes in another order is rejected. Nothing in the node depends on the position of an envelope; the node keeps collecting multisig signatures in the order they arrive and the SDK orders them when the transaction is assembled.

### 5.3 Contract statement

- As today: the canonical string is `<kind>|<chainId>|<cid>|<fields>`, and the signer's public key is one of the fields.
- The public key field holds the hybrid public key as one string: the secp256k1 key in hexadecimal directly followed by the ML-DSA key in Base64, 2,670 characters. Base64 has no `|` character.
- The signed statement carries the envelope in place of `publicKey` and `signature`. It is valid when the envelope verifies over the canonical string and its two keys, joined, are one of the fields.
- The sale acceptance fields are unchanged: `saleId`, `buyerAddress`, `buyerPublicKey`, `btcRefundAddress`.

### 5.4 Peer request

- `X-SB-Signature: <base64 of the ECDSA DER signature>.<base64 of the ML-DSA signature>`, about 4.5 KB.
- The keys come from the peer configuration, as today.
- To check in the node step: the value against the HTTP header size limit of the server.

### 5.5 Multisig list request

- As today: `GET /api/v1/multisig` returns the requests in which the given public key is an authorised signer.
- The key is written as two `signer` values, one per entry of the `publickey` list, in the list's order: `?signer=<66 hex>&signer=<2,604 Base64, URL-encoded>&status=<status>`. The address is about 2,900 characters.
- A key is an authorised signer when its two entries equal the `publickey` list of one of the request's authorised signers.

## 6. Addresses

### 6.1 Form

`Base58Check(version, payload)`: two version bytes, a 32-byte payload, a 4-byte checksum (double SHA-256, as today). An address has 52 characters.

| Address | Version bytes | Starts with |
|---|---|---|
| User | `0xAA 0x2B` | `SB` |
| Contract | `0x4B 0x87` | `CB` |

- Two version bytes are needed: with a 32-byte payload a single version byte gives a fixed first character only among the digits `2` to `9`, never a letter. These values keep `S` for users and `C` for contracts.
- `validateAddress` and the other checks require a 32-byte payload in place of 20.

### 6.2 User address

```
payload = BLAKE2b-256( "SB-ADDR" || len || scheme || key1 || key2 )
```

| Part | Bytes |
|---|---|
| `"SB-ADDR"` | 7, ASCII |
| `len` | 1, the length of the scheme identifier (19) |
| `scheme` | 19, ASCII `secp256k1+ml-dsa-65` |
| `key1` | 33, the secp256k1 public key |
| `key2` | 1,952, the ML-DSA public key |

- One address commits to the scheme and to both keys. Changing either key gives another address.
- **Ownership rule:** an envelope controls an address when the address computed from its `scheme` and `publickey` equals it. At least one envelope of a transaction must control `from`, as today.

### 6.3 Contract addresses

The two existing constructions keep their layout; only the hash becomes BLAKE2b-256.

```
deployed contract: BLAKE2b-256( file path || deployer public key || chainId )
from a 32-byte id: BLAKE2b-256( "SB-CID" || chainId || cid )
```

- `deployer public key` is the deployer's hybrid public key: the two keys joined, secp256k1 first, 1,985 bytes, in place of the 33-byte key.
- `chainId` is 4 bytes, big-endian in the first construction and little-endian in the second, as today.

## 7. What does not change

- The signing preimages of transactions, blocks, set attestations and statements.
- The block hash, the Merkle root and all hash functions.
- The multi-signature model: independent signers, thresholds decided by the contracts.
- The wallet file format and its encryption.

## 8. Size and speed

| Item | Bytes | Characters in JSON |
|---|---|---|
| Hybrid public key | 1,985 | 2,670 |
| Hybrid signature | about 3,380 | about 4,555 |
| One envelope | about 5,365 | about 7.3 KB |

With hexadecimal for all four values one envelope would be about 10.8 KB.

Measured on the development PC with Node 26.11.1: ML-DSA-65 signing 0.6 ms, verification 0.13 ms.

## 9. Test vectors

### 9.1 How they were produced

- Not from the SDK. Keys by `@scure/bip39` and `@scure/bip32`; BLAKE2b and SHA-256 by `@noble/hashes`; ML-DSA by Node's `node:crypto`.
- Every ML-DSA public key below was also produced by `@noble/post-quantum` 0.7.1 from the same seed, with an identical result.
- The same seed gives the same ML-DSA public key in NW.js 0.119.2 (Node 26.12.1).
- The mnemonic and keys are public test values. Never use them for anything but tests.

### 9.2 Mnemonic and seed

| Item | Value |
|---|---|
| Mnemonic | `abandon` 23 times, then `art` |
| Passphrase | empty |
| BIP39 seed | `408b285c123836004f4b8842c89324c1f01382450c0d439af345ba7fc49acf705489c6fc77dbd4e3dc1dd8cc6bc9f043db8ada1e243c4a0eafb290d399480840` |

A 12-word mnemonic must be refused: `abandon` 11 times, then `about`.

### 9.3 Keys and user addresses

The ML-DSA public key is given by its BLAKE2b-256 hash and its first and last 8 bytes; the full value is 1,952 bytes.

**Account 0, index 0**

| Item | Value |
|---|---|
| secp256k1 path | `m/44'/19640701'/0'/0/0` |
| secp256k1 private key | `26cf91088c641af09588d845ff7c1c354c6b2c0d911010adfaf44a4447e15860` |
| secp256k1 public key | `039d8e8e9816a8b76818b0efb635577785c026be5d3b46e18241930ab9dd2136cd` |
| ML-DSA path | `m/44'/19640701'/0'/1'/0'` |
| ML-DSA seed | `0e3177d3fe7fcbd7caa5b7f0fdd2e208da818fa1f32fb637b772ab40ccf6579a` |
| ML-DSA public key, BLAKE2b-256 | `a3f0231f25f1e30da179c9b40f456a03bc5275dc4c63c4935c7cd86cd0138d58` |
| ML-DSA public key, first and last 8 bytes | `da6c28a1b2c760f6` … `c9b0bda052491d1a` |
| Address payload | `83f08eaad9b51357a0d4dd4e67363b84d3a1babf5a8e2e29d3ac915039d728a7` |
| Address | `SB2nKF6vFo9r5MFAakEfaQLLNNT7mxnSEf3QRXB9jjmE2hfFXHzz` |

**Account 0, index 1**

| Item | Value |
|---|---|
| secp256k1 path | `m/44'/19640701'/0'/0/1` |
| secp256k1 private key | `65548c4e30c1a15dab3fc3272fe6a59f3629296a485c6a375bc03d51972c05d9` |
| secp256k1 public key | `03314ffa45cd5604a12f520aa60948038823cc2ef401fd3b12ae6eccc36ca63b35` |
| ML-DSA path | `m/44'/19640701'/0'/1'/1'` |
| ML-DSA seed | `335f588bb3274e28c4fcfab9709235a23a00bcc960f09f499640f29b881251b1` |
| ML-DSA public key, BLAKE2b-256 | `3d50be99f0e8b03e08e1b6c544e28bf121ab481d4e7ca8f979835d85afb9b138` |
| ML-DSA public key, first and last 8 bytes | `fac995de00ff2a0a` … `4d09b5ac82b97a6b` |
| Address | `SB1xHChLdsU33amYNcUBmmHJzyx93DvKpqZmgYnWhsTwLegXSaUh` |

**Account 1, index 0**

| Item | Value |
|---|---|
| secp256k1 path | `m/44'/19640701'/1'/0/0` |
| secp256k1 private key | `6a2abefdddd3c49c482455fd13dae01dadf4f3f152ffcbed40d48df65ca1a99a` |
| secp256k1 public key | `02ae61cd47996178bd44124a87ff43cc956a5bc2650d3d6316b6dc154c82b1bf70` |
| ML-DSA path | `m/44'/19640701'/1'/1'/0'` |
| ML-DSA seed | `49780fc2019910f217f90fe97134cad0c1c311b4242f7a37daff7b1363ecb36b` |
| ML-DSA public key, BLAKE2b-256 | `2f7225d2b586cf85f87ac2e88939fe4e1a619cf771399487dc6ce6766ac53e52` |
| ML-DSA public key, first and last 8 bytes | `94ca358fb244d6f4` … `84366736748ebadf` |
| Address | `SB3E3WA5vMGC1vR8R3aXVFo9jQK7iMgUqMB8AUsqPK5cV9T4jU9V` |

### 9.4 Contract addresses

Chain id 1337.

| Construction | Input | Address |
|---|---|---|
| Deployed contract | file path `dist/node/smart-contracts/governance/governance_v1.js`, deployer: account 0, index 0 | `CB2yEyW7jEgWH4rpD3jmNyJX4gPJ8yp4wdhsRkYHKtKVcuEz1gwn` |
| From a 32-byte id | id: 32 bytes of `0x11` | `CB3CFEe4VomJTFPaCmZt2uageVKGMmXR8nZypgfsqpEoMa5jHoCZ` |

### 9.5 Signature cases

ML-DSA signing is randomised, so a signature is not a fixed value. The cases are checked against a second implementation at test time, the way the SDK's vectors script already checks ECDSA against OpenSSL. The second ML-DSA implementation is `@noble/post-quantum`, as a development dependency only.

Keys: account 0, index 0. Data: the signing preimage of a transfer transaction.

| # | Case | Expected |
|---|---|---|
| 1 | Signature made by the SDK, ML-DSA part checked by the second implementation with the context | verifies |
| 2 | ML-DSA signature made by the second implementation with the context, checked by the SDK | verifies |
| 3 | ML-DSA signature made without the context string | rejected |
| 4 | Envelope with the ECDSA signature changed by one bit | rejected |
| 5 | Envelope with the ML-DSA signature changed by one bit | rejected |
| 6 | Envelope with the ML-DSA signature removed (one entry in the list) | rejected |
| 7 | Envelope with another scheme identifier, for example `secp256k1` | rejected |
| 8 | Envelope whose ML-DSA public key is replaced by another valid key, with a valid signature of that key | signature verifies, the envelope does not control the address |
| 9 | Data changed by one byte | rejected |
| 10 | Two signatures of the same data by the same key | differ, both verify |
| 11 | Transaction id of a signed transaction, computed before and after it goes through the deterministic JSON | equal |
| 12 | Envelope whose ECDSA signature has `s` replaced by `n - s` (high-S) | rejected |
| 13 | Envelope with the secp256k1 public key or the ECDSA signature written in upper-case hexadecimal | rejected |
| 14 | Envelope with the ML-DSA public key in another Base64 spelling of the same bytes (the unused bits of the last character before the padding changed). The ML-DSA signature has no such spelling: 3,309 bytes need no padding | rejected |
| 15 | Signed transaction whose envelope has an extra field | rejected; it would have another transaction id |
| 16 | Signed transaction with two or three envelopes in any order other than ascending by public key | rejected; it would have another transaction id. The SDK writes the one order from signers or collected signatures given in any order |

Cases 1, 2 and 3 were run on 5 December 2026 between `node:crypto` and `@noble/post-quantum` with the results above.
