# CallLedger (Arc)

RogueTrader's money and timestamp layer on Arc testnet.

- **pay**: the user pays the check fee in native USDC under a random request ID. One transaction, no approve step.
- **anchor**: the server records the Morse entry ID and the verdict's fingerprint after locking the verdict on Walrus. The block time proves the verdict existed before the window closed.
- **grade**: only possible after the window closes. Records the outcome and the grade's fingerprint.
- **refunds**: the server refunds at once if the Morse write fails. If nothing is anchored within 15 minutes, the payer can take the fee back themselves.

Amounts are native USDC with **18 decimals** (0.05 USDC = `5e16`). The ERC-20 view at `0x3600…0000` uses 6 decimals, and this contract never touches it.

## Run

```
cd contracts
forge install foundry-rs/forge-std --no-git
forge test -vv
```

## Deploy to Arc testnet (chain 5042002)

Get testnet USDC (it's also the gas token) from https://faucet.circle.com, then:

```
export DEPLOYER_PRIVATE_KEY=0x...
export SERVER_ADDRESS=0x...        # the EVM address the RogueTrader server signs with
forge script script/Deploy.s.sol --rpc-url arc_testnet --broadcast
```
