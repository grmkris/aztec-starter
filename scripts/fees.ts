import {
    createWalletClient,
    http,
} from 'viem';
import { foundry } from 'viem/chains'
import { mnemonicToAccount } from 'viem/accounts';
import { FeeJuiceContract } from "@aztec/noir-contracts.js/FeeJuice";
import { FPCContract } from "@aztec/noir-contracts.js/FPC";
import { PodRacingContract } from "../src/artifacts/PodRacing.js"
import { TokenContract } from "@aztec/noir-contracts.js/Token";
import { SponsoredFeePaymentMethod, FeeJuicePaymentMethodWithClaim, PrivateFeePaymentMethod, PublicFeePaymentMethod } from '@aztec/aztec.js/fee';
import { getSponsoredFPCInstance } from "../src/utils/sponsored_fpc.js";
import { createEthereumChain } from '@aztec/ethereum/chain';
import { createExtendedL1Client } from '@aztec/ethereum/client';
import { deploySchnorrAccount } from "../src/utils/deploy_account.js";
import { setupWallet } from "../src/utils/setup_wallet.js";
import { type Logger, createLogger } from '@aztec/foundation/log';
import { Fr } from '@aztec/aztec.js/fields';
import { GrumpkinScalar } from '@aztec/foundation/curves/grumpkin';
import { L1FeeJuicePortalManager } from '@aztec/aztec.js/ethereum';
import { SponsoredFPCContractArtifact } from '@aztec/noir-contracts.js/SponsoredFPC';
import { getCanonicalFeeJuice } from '@aztec/protocol-contracts/fee-juice';
import { createAztecNodeClient } from '@aztec/aztec.js/node';
import { AztecAddress } from '@aztec/aztec.js/addresses';
import { NO_FROM } from '@aztec/aztec.js/account';
import { getAztecNodeUrl, getTimeouts } from '../config/config.js';
import { GasSettings } from '@aztec/stdlib/gas';

const MNEMONIC = 'test test test test test test test test test test test junk';
const FEE_FUNDING_FOR_TESTER_ACCOUNT = 1000000000000000000000n;

async function main() {

    let logger: Logger;

    logger = createLogger('aztec:aztec-starter');

    const wallet = await setupWallet();
    const nodeUrl = getAztecNodeUrl();
    const node = createAztecNodeClient(nodeUrl);
    const nodeInfo = await node.getNodeInfo();

    const chain = createEthereumChain(['http://localhost:8545'], nodeInfo.l1ChainId);
    const l1Client = createExtendedL1Client(chain.rpcUrls, MNEMONIC, chain.chainInfo);

    // === L1-L2 TRACING: Log L1 chain state and protocol contract addresses ===
    const l1BlockNumber = await l1Client.getBlockNumber();
    logger.info(`\n=== L1 Chain State ===`);
    logger.info(`L1 Chain ID: ${nodeInfo.l1ChainId}`);
    logger.info(`L1 Block Number: ${l1BlockNumber}`);
    logger.info(`L1 RPC URL: http://localhost:8545`);
    logger.info(`\n=== L1 Protocol Contract Addresses ===`);
    const l1Addrs = nodeInfo.l1ContractAddresses;
    for (const [name, addr] of Object.entries(l1Addrs)) {
        logger.info(`  ${name}: ${addr}`);
    }
    logger.info(`=== End L1 Info ===\n`);

    // Setup Schnorr AccountManager

    const account1 = await deploySchnorrAccount(wallet);

    let secretKey = Fr.random();
    let signingKey = GrumpkinScalar.random();
    let salt = Fr.random();
    let account2 = await wallet.createSchnorrAccount(secretKey, salt, signingKey);
    const feeJuiceRecipient = account2.address;

    // Setup and bridge fee asset to L2 to get fee juice

    const feeJuicePortalManager = await L1FeeJuicePortalManager.new(
        node,
        l1Client,
        logger,
    );

    logger.info(`\n=== L1→L2 Bridge: Depositing ETH on L1 portal ===`);
    logger.info(`Recipient (L2): ${feeJuiceRecipient}`);
    logger.info(`Amount: ${FEE_FUNDING_FOR_TESTER_ACCOUNT}`);
    const claim = await feeJuicePortalManager.bridgeTokensPublic(feeJuiceRecipient, FEE_FUNDING_FOR_TESTER_ACCOUNT, true);

    logger.info(`\n=== L1→L2 Bridge: Message created ===`);
    logger.info(`Message Leaf Index: ${claim.messageLeafIndex}`);
    logger.info(`Claim Amount: ${claim.claimAmount}`);
    logger.info(`Claim Secret: ${claim.claimSecret}`);
    logger.info(`Status: ETH locked on L1, message in Inbox. Need ~2 L2 blocks before claimable.`);
    logger.info(`Fee Juice minted to ${feeJuiceRecipient} on L2.`)

    // set up sponsored fee payments
    const sponsoredFPC = await getSponsoredFPCInstance();
    await wallet.registerContract(sponsoredFPC, SponsoredFPCContractArtifact);
    const paymentMethod = new SponsoredFeePaymentMethod(sponsoredFPC.address);
    const timeouts = getTimeouts();

    // Two arbitrary txs to make the L1 message available on L2
    // (L1 messages need ~2 L2 blocks to become consumable)
    logger.info(`\n=== Advancing L2 blocks to make L1 message consumable ===`);
    // Simulate before sending to surface revert reasons
    const podRacingDeploy = PodRacingContract.deploy(wallet, account1.address);
    await podRacingDeploy.simulate({ from: account1.address });
    const { contract: podRacingContract } = await podRacingDeploy.send({
        from: account1.address,
        fee: { paymentMethod },
        wait: { timeout: timeouts.deployTimeout }
    });

    const bananaCoinDeploy = TokenContract.deploy(wallet, account1.address, "bananaCoin", "BNC", 18);
    await bananaCoinDeploy.simulate({ from: account1.address });
    const { contract: bananaCoin } = await bananaCoinDeploy.send({
        from: account1.address,
        fee: { paymentMethod },
        wait: { timeout: timeouts.deployTimeout }
    });

    // Claim Fee Juice & Pay Fees yourself
    logger.info(`\n=== L2 Claim: Consuming L1 message and deploying account ===`);
    logger.info(`Claiming bridged Fee Juice + deploying account in one tx`);

    const claimAndPay = new FeeJuicePaymentMethodWithClaim(account2.address, claim);
    const deployMethod = await account2.getDeployMethod();
    await deployMethod.send({ from: NO_FROM, fee: { paymentMethod: claimAndPay }, wait: { timeout: timeouts.deployTimeout } });
    logger.info(`New account at ${account2.address} deployed using claimed funds for fees.`);
    logger.info(`L1→L2 lifecycle complete: ETH on L1 → Inbox message → Fee Juice on L2 → account deployed`)

    // Pay fees yourself

    // Create a new game on the pod racing contract, interacting from the newWallet
    const gameId = Fr.random();
    await podRacingContract.methods.create_game(gameId).simulate({ from: account2.address });
    await podRacingContract.methods.create_game(gameId).send({
        from: account2.address,
        wait: { timeout: timeouts.txTimeout }
    });
    logger.info(`Game created from new account, paying fees via newWallet.`)

    // Private Fee Payments via FPC

    // Must use a Fee Paying Contract (FPC) to pay fees privately
    // Need to deploy an FPC to use Private Fee payment methods

    // This uses bananaCoin as the fee paying asset that will be exchanged for fee juice
    const fpcDeploy = FPCContract.deploy(wallet, bananaCoin.address, account1.address);
    await fpcDeploy.simulate({ from: account1.address });
    const { contract: fpc } = await fpcDeploy.send({
        from: account1.address,
        fee: { paymentMethod },
        wait: { timeout: timeouts.deployTimeout }
    });
    const fpcClaim = await feeJuicePortalManager.bridgeTokensPublic(fpc.address, FEE_FUNDING_FOR_TESTER_ACCOUNT, true);
    // 2 public txs to make the bridged fee juice available
    // Mint some bananaCoin and send to the newWallet to pay fees privately
    await bananaCoin.methods.mint_to_private(account2.address, FEE_FUNDING_FOR_TESTER_ACCOUNT).simulate({ from: account1.address });
    await bananaCoin.methods.mint_to_private(account2.address, FEE_FUNDING_FOR_TESTER_ACCOUNT).send({
        from: account1.address,
        fee: { paymentMethod },
        wait: { timeout: timeouts.txTimeout }
    });
    // mint some public bananaCoin to the newWallet to pay fees publicly
    await bananaCoin.methods.mint_to_public(account2.address, FEE_FUNDING_FOR_TESTER_ACCOUNT).simulate({ from: account1.address });
    await bananaCoin.methods.mint_to_public(account2.address, FEE_FUNDING_FOR_TESTER_ACCOUNT).send({
        from: account1.address,
        fee: { paymentMethod },
        wait: { timeout: timeouts.txTimeout }
    });
    const { result: bananaBalance } = await bananaCoin.methods.balance_of_private(account2.address).simulate({
        from: account2.address
    });

    logger.info(`BananaCoin balance of newWallet is ${bananaBalance}`)

    const feeJuiceInstance = await getCanonicalFeeJuice();
    await wallet.registerContract(feeJuiceInstance.instance, FeeJuiceContract.artifact);
    const feeJuice = await FeeJuiceContract.at(feeJuiceInstance.address, wallet);

    await feeJuice.methods.claim(fpc.address, fpcClaim.claimAmount, fpcClaim.claimSecret, fpcClaim.messageLeafIndex).send({ from: account2.address, wait: { timeout: timeouts.txTimeout } });

    logger.info(`Fpc fee juice balance ${(await feeJuice.methods.balance_of_public(fpc.address).simulate({
        from: account2.address
    })).result}`);

    const maxFeesPerGas = (await node.getCurrentMinFees()).mul(1.5);
    const gasSettings = GasSettings.default({ maxFeesPerGas });

    const privateFee = new PrivateFeePaymentMethod(fpc.address, account2.address, wallet, gasSettings);
    await bananaCoin.methods.transfer_in_private(account2.address, account1.address, 10, 0).simulate({ from: account2.address });
    await bananaCoin.methods.transfer_in_private(account2.address, account1.address, 10, 0).send({
        from: account2.address,
        fee: { paymentMethod: privateFee },
        wait: { timeout: timeouts.txTimeout }
    });

    logger.info(`Transfer paid with fees via the FPC, privately.`)

    // Public Fee Payments via FPC

    const publicFee = new PublicFeePaymentMethod(fpc.address, account2.address, wallet, gasSettings);
    await bananaCoin.methods.transfer_in_private(account2.address, account1.address, 10, 0).simulate({ from: account2.address });
    await bananaCoin.methods.transfer_in_private(account2.address, account1.address, 10, 0).send({
        from: account2.address,
        fee: { paymentMethod: publicFee },
        wait: { timeout: timeouts.txTimeout }
    });
    logger.info(`Transfer paid with fees via the FPC, publicly.`)

    // Sponsored Fee Payment

    // This method will only work in environments where there is a sponsored fee contract deployed
    const sponsoredPaymentMethod = new SponsoredFeePaymentMethod(sponsoredFPC.address);
    await bananaCoin.methods.transfer_in_private(account2.address, account1.address, 10, 0).simulate({ from: account2.address });
    await bananaCoin.methods.transfer_in_private(account2.address, account1.address, 10, 0).send({
        from: account2.address,
        fee: { paymentMethod: sponsoredPaymentMethod },
        wait: { timeout: timeouts.txTimeout }
    });
    logger.info(`Transfer paid with fees from Sponsored FPC.`)

    // === SUMMARY ===
    logger.info(`\n${'='.repeat(60)}`);
    logger.info(`=== L1-L2 Integration Summary ===`);
    logger.info(`${'='.repeat(60)}`);
    logger.info(`L1 Chain: Anvil (chain ID ${nodeInfo.l1ChainId}) at http://localhost:8545`);
    logger.info(`L2 Node: Aztec at http://localhost:8080`);
    logger.info(`\nPortal flow: L1 ETH → FeeJuice Portal → Inbox → L2 claim → Fee Juice`);
    logger.info(`\nFee strategies demonstrated:`);
    logger.info(`  1. Fee Juice (bridged from L1) — requires L1 interaction`);
    logger.info(`  2. Private FPC — private token swap for fees`);
    logger.info(`  3. Public FPC — public token swap for fees`);
    logger.info(`  4. Sponsored — pre-deployed FPC pays, no user cost`);
    logger.info(`${'='.repeat(60)}\n`);
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("Error:", error);
    process.exit(1);
  });

// from here: https://github.com/AztecProtocol/aztec-packages/blob/ecbd59e58006533c8885a8b2fadbd9507489300c/yarn-project/end-to-end/src/fixtures/utils.ts#L534
function getL1WalletClient(rpcUrl: string, index: number) {
    const hdAccount = mnemonicToAccount(MNEMONIC, { addressIndex: index });
    return createWalletClient({
        account: hdAccount,
        chain: foundry,
        transport: http(rpcUrl),
    });
}
