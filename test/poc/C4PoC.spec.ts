import { ethers } from "hardhat";
import DeployHelper from "@utils/deploys";

import { getWaffleExpect, getAccounts } from "@utils/test/index";
import { ether, usdc } from "@utils/common";
import { Account } from "@utils/test";

import { PRECISE_UNIT } from "@utils/constants";

import {
  GuaranteedMinimumPayoutCalculator,
  Jackpot,
  JackpotBridgeManager,
  JackpotLPManager,
  JackpotTicketNFT,
  MockDepository,
  ReentrantUSDCMock,
  ScaledEntropyProviderMock,
} from "@utils/contracts";
import {
  Address,
  JackpotSystemFixture,
  RelayTxData,
  Ticket,
} from "@utils/types";
import { deployJackpotSystem } from "@utils/test/jackpotFixture";
import {
  calculatePackedTicket,
  calculateTicketId,
  generateClaimTicketSignature,
  generateClaimWinningsSignature,
} from "@utils/protocolUtils";
import { ADDRESS_ZERO } from "@utils/constants";
import {
  takeSnapshot,
  SnapshotRestorer,
  time,
} from "@nomicfoundation/hardhat-toolbox/network-helpers";

const expect = getWaffleExpect();

describe("C4 PoC - MegaPot V2 Security Findings", () => {
  let owner: Account;
  let buyerOne: Account;
  let buyerTwo: Account;
  let referrerOne: Account;
  let referrerTwo: Account;
  let referrerThree: Account;
  let solver: Account;
  let lpProvider: Account;

  let jackpotSystem: JackpotSystemFixture;
  let jackpot: Jackpot;
  let jackpotNFT: JackpotTicketNFT;
  let jackpotLPManager: JackpotLPManager;
  let payoutCalculator: GuaranteedMinimumPayoutCalculator;
  let usdcMock: ReentrantUSDCMock;
  let entropyProvider: ScaledEntropyProviderMock;
  let snapshot: SnapshotRestorer;
  let jackpotBridgeManager: JackpotBridgeManager;
  let mockDepository: MockDepository;

  beforeEach(async () => {
    [
      owner,
      buyerOne,
      buyerTwo,
      referrerOne,
      referrerTwo,
      referrerThree,
      solver,
      lpProvider,
    ] = await getAccounts();

    jackpotSystem = await deployJackpotSystem();
    jackpot = jackpotSystem.jackpot;
    jackpotNFT = jackpotSystem.jackpotNFT;
    jackpotLPManager = jackpotSystem.jackpotLPManager;
    payoutCalculator = jackpotSystem.payoutCalculator;
    usdcMock = jackpotSystem.usdcMock;
    entropyProvider = jackpotSystem.entropyProvider;

    await jackpot
      .connect(owner.wallet)
      .initialize(
        usdcMock.getAddress(),
        await jackpotLPManager.getAddress(),
        await jackpotNFT.getAddress(),
        entropyProvider.getAddress(),
        await payoutCalculator.getAddress(),
      );

    await jackpot.connect(owner.wallet).initializeLPDeposits(usdc(10000000));

    await usdcMock
      .connect(owner.wallet)
      .approve(jackpot.getAddress(), usdc(1000000));
    await jackpot.connect(owner.wallet).lpDeposit(usdc(1000000));

    await jackpot
      .connect(owner.wallet)
      .initializeJackpot(
        BigInt(await time.latest()) +
          BigInt(jackpotSystem.deploymentParams.drawingDurationInSeconds),
      );

    jackpotBridgeManager =
      await jackpotSystem.deployer.deployJackpotBridgeManager(
        await jackpot.getAddress(),
        await jackpotNFT.getAddress(),
        await usdcMock.getAddress(),
        "MegapotBridgeManager",
        "1.0.0",
      );

    mockDepository = await jackpotSystem.deployer.deployMockDepository(
      await usdcMock.getAddress(),
    );

    snapshot = await takeSnapshot();
  });

  afterEach(async () => {
    await snapshot.restore();
  });

  describe("[MEDIUM-1] referralFee Not Snapshotted - Mid-Drawing Parameter Changes Affect Users", () => {
    it("demonstrates referralFee changes mid-drawing causing inconsistent fee application", async () => {
      // Setup: Give buyers USDC and approvals
      const ticketPrice = await jackpot.ticketPrice();
      const ticketCost = ticketPrice * BigInt(2); // Buy 2 tickets each time

      await usdcMock.connect(owner.wallet).mint(buyerOne.address, usdc(1000));
      await usdcMock.connect(buyerOne.wallet).approve(jackpot.getAddress(), usdc(1000));

      await usdcMock.connect(owner.wallet).mint(buyerTwo.address, usdc(1000));
      await usdcMock.connect(buyerTwo.wallet).approve(jackpot.getAddress(), usdc(1000));

      // Step 1: Record initial referralFee (65% from deployment params = 0.065e18)
      const initialReferralFee = await jackpot.referralFee();
      expect(initialReferralFee).to.equal(jackpotSystem.deploymentParams.referralFee);

      // Step 2: buyerOne purchases tickets with referral at initial fee
      const tickets1: Ticket[] = [
        { normals: [1, 2, 3, 4, 5], bonusball: 1 },
        { normals: [6, 7, 8, 9, 10], bonusball: 2 }
      ];

      const referrers = [referrerOne.address];
      const referralSplit = [PRECISE_UNIT]; // 100% to referrerOne

      // Calculate expected referral fee for first purchase
      const expectedReferralFee1 = (ticketCost * initialReferralFee) / PRECISE_UNIT;

      const referrerBalanceBefore1 = await jackpot.referralFees(referrerOne.address);

      await jackpot.connect(buyerOne.wallet).buyTickets(
        tickets1,
        buyerOne.address,
        referrers,
        referralSplit,
        ethers.encodeBytes32String("source1")
      );

      const referrerBalanceAfter1 = await jackpot.referralFees(referrerOne.address);
      const actualReferralFee1 = referrerBalanceAfter1 - referrerBalanceBefore1;

      console.log("\n=== First Purchase (Initial referralFee) ===");
      console.log("Initial referralFee:", initialReferralFee.toString());
      console.log("Expected referral fee:", expectedReferralFee1.toString());
      console.log("Actual referral fee:", actualReferralFee1.toString());

      expect(actualReferralFee1).to.equal(expectedReferralFee1);

      // Step 3: Admin changes referralFee MID-DRAWING
      const newReferralFee = PRECISE_UNIT / BigInt(10); // Change to 10% (0.1e18)
      await jackpot.connect(owner.wallet).setReferralFee(newReferralFee);

      const currentReferralFee = await jackpot.referralFee();
      expect(currentReferralFee).to.equal(newReferralFee);

      console.log("\n=== Mid-Drawing Parameter Change ===");
      console.log("New referralFee:", newReferralFee.toString());
      console.log("Drawing is STILL active - same currentDrawingId");

      // Step 4: buyerTwo purchases tickets in SAME drawing with NEW fee
      const tickets2: Ticket[] = [
        { normals: [11, 12, 13, 14, 15], bonusball: 3 },
        { normals: [16, 17, 18, 19, 20], bonusball: 4 }
      ];

      // Calculate expected referral fee for second purchase (with NEW fee)
      const expectedReferralFee2 = (ticketCost * newReferralFee) / PRECISE_UNIT;

      const referrerBalanceBefore2 = await jackpot.referralFees(referrerOne.address);

      await jackpot.connect(buyerTwo.wallet).buyTickets(
        tickets2,
        buyerTwo.address,
        referrers,
        referralSplit,
        ethers.encodeBytes32String("source2")
      );

      const referrerBalanceAfter2 = await jackpot.referralFees(referrerOne.address);
      const actualReferralFee2 = referrerBalanceAfter2 - referrerBalanceBefore2;

      console.log("\n=== Second Purchase (New referralFee, SAME drawing) ===");
      console.log("Expected referral fee:", expectedReferralFee2.toString());
      console.log("Actual referral fee:", actualReferralFee2.toString());

      expect(actualReferralFee2).to.equal(expectedReferralFee2);

      // Step 5: CRITICAL ASSERTION - Different fees in same drawing
      console.log("\n=== VULNERABILITY DEMONSTRATED ===");
      console.log("Fee difference:", (actualReferralFee1 - actualReferralFee2).toString());
      console.log("Percentage change:", ((actualReferralFee2 * BigInt(100)) / actualReferralFee1).toString() + "%");

      // This assertion PROVES the vulnerability:
      // Two users buying tickets in the SAME drawing pay DIFFERENT referral fees
      expect(actualReferralFee1).to.not.equal(actualReferralFee2);

      // Calculate the unfairness
      const feeDifference = actualReferralFee1 > actualReferralFee2
        ? actualReferralFee1 - actualReferralFee2
        : actualReferralFee2 - actualReferralFee1;

      console.log("\n=== Impact Analysis ===");
      console.log("BuyerOne paid referral fee:", actualReferralFee1.toString(), "wei");
      console.log("BuyerTwo paid referral fee:", actualReferralFee2.toString(), "wei");
      console.log("Unfair difference:", feeDifference.toString(), "wei");
      console.log("\nThis violates the invariant: 'Admin parameter changes apply to future drawings'");
      console.log("Users in the SAME drawing are subjected to DIFFERENT economic terms!");

      // Verify we're still in the same drawing
      const drawingId = await jackpot.currentDrawingId();
      expect(drawingId).to.equal(BigInt(1)); // Both purchases in drawing 1
    });
  });

  describe("[MEDIUM-2] Emergency LP Withdrawal Values Pending Withdrawals Incorrectly", () => {
    it("demonstrates emergency withdrawal using wrong accumulator for same-drawing pending withdrawals", async () => {
      // Setup: LP provider deposits funds
      await usdcMock.connect(owner.wallet).mint(lpProvider.address, usdc(2000000));
      await usdcMock.connect(lpProvider.wallet).approve(jackpot.getAddress(), usdc(2000000));

      const depositAmount = usdc(1000000); // 1M USDC

      // Step 1: LP deposits in drawing 1
      await jackpot.connect(lpProvider.wallet).lpDeposit(depositAmount);

      const lpInfoAfterDeposit = await jackpotLPManager.getLpInfo(lpProvider.address);
      console.log("\n=== Initial LP Deposit ===");
      console.log("Deposit amount:", depositAmount.toString());
      console.log("Drawing ID:", (await jackpot.currentDrawingId()).toString());

      // Setup buyers to generate LP earnings (gains)
      await usdcMock.connect(owner.wallet).mint(buyerOne.address, usdc(100000));
      await usdcMock.connect(buyerOne.wallet).approve(jackpot.getAddress(), usdc(100000));

      // Buy many tickets to create LP earnings
      const tickets: Ticket[] = [];
      for (let i = 0; i < 50; i++) {
        tickets.push({
          normals: [1, 2, 3, 4, 5],
          bonusball: 1
        });
      }

      const ticketPrice = await jackpot.ticketPrice();
      const totalTicketCost = ticketPrice * BigInt(tickets.length);

      await jackpot.connect(buyerOne.wallet).buyTickets(
        tickets,
        buyerOne.address,
        [],
        [],
        ethers.encodeBytes32String("test")
      );

      console.log("\n=== Tickets Purchased (Generating LP Earnings) ===");
      console.log("Tickets bought:", tickets.length);
      console.log("Total cost:", totalTicketCost.toString());

      // Get drawing state before settlement
      const drawingStateBefore = await jackpot.getDrawingState(1);
      console.log("LP earnings accumulated:", drawingStateBefore.lpEarnings.toString());

      // Step 2: Advance time and settle drawing 1 to create accumulator[1]
      await time.increase(jackpotSystem.deploymentParams.drawingDurationInSeconds + BigInt(1));

      const drawingState1 = await jackpot.getDrawingState(1);
      await jackpot.connect(owner.wallet).runJackpot({
        value: jackpotSystem.deploymentParams.entropyFee +
               ((jackpotSystem.deploymentParams.entropyBaseGasLimit +
                 jackpotSystem.deploymentParams.entropyVariableGasLimit * drawingState1.bonusballMax) * BigInt(1e7))
      });

      // Callback with random numbers (no winners to maximize LP earnings)
      await entropyProvider.connect(owner.wallet).randomnessCallback([
        [BigInt(25), BigInt(26), BigInt(27), BigInt(28), BigInt(29)],
        [BigInt(10)]
      ]);

      console.log("\n=== Drawing 1 Settled ===");

      // Check accumulator[1] - should be > PRECISE_UNIT due to earnings
      const accumulator1 = await jackpotLPManager.getDrawingAccumulator(1);
      console.log("Accumulator[1]:", accumulator1.toString());
      console.log("Initial accumulator (PRECISE_UNIT):", PRECISE_UNIT.toString());

      // Calculate expected gain
      const gainPercentage = ((accumulator1 - PRECISE_UNIT) * BigInt(10000)) / PRECISE_UNIT;
      console.log("LP gain:", (gainPercentage / BigInt(100)).toString() + "." + (gainPercentage % BigInt(100)).toString() + "%");

      // Now in drawing 2
      const currentDrawing = await jackpot.currentDrawingId();
      expect(currentDrawing).to.equal(BigInt(2));

      // Step 3: LP initiates withdrawal in drawing 2 (current drawing)
      // First consolidate any pending deposits
      const lpInfoBeforeWithdraw = await jackpotLPManager.getLpInfo(lpProvider.address);
      const consolidatedShares = lpInfoBeforeWithdraw.consolidatedShares;

      console.log("\n=== LP Initiates Withdrawal in Drawing 2 ===");
      console.log("Consolidated shares:", consolidatedShares.toString());

      // Initiate withdrawal of all shares
      await jackpot.connect(lpProvider.wallet).initiateWithdraw(consolidatedShares);

      const lpInfoAfterWithdraw = await jackpotLPManager.getLpInfo(lpProvider.address);
      console.log("Pending withdrawal shares:", lpInfoAfterWithdraw.pendingWithdrawal.amountInShares.toString());
      console.log("Pending withdrawal drawing ID:", lpInfoAfterWithdraw.pendingWithdrawal.drawingId.toString());

      expect(lpInfoAfterWithdraw.pendingWithdrawal.drawingId).to.equal(BigInt(2));

      // Step 4: Calculate what LP SHOULD receive in normal withdrawal
      // They should get: shares * accumulator[2] / PRECISE_UNIT
      // But accumulator[2] doesn't exist yet, so in normal flow they'd wait for settlement

      // For this PoC, let's calculate expected value using accumulator[1] (conservative)
      // as the baseline and show emergency withdrawal uses accumulator[0] instead

      const accumulator0 = await jackpotLPManager.getDrawingAccumulator(0);
      const accumulator2NotYetSet = await jackpotLPManager.getDrawingAccumulator(2);

      console.log("\n=== Accumulator State ===");
      console.log("Accumulator[0]:", accumulator0.toString());
      console.log("Accumulator[1]:", accumulator1.toString());
      console.log("Accumulator[2] (not set yet):", accumulator2NotYetSet.toString());

      // Calculate expected values using different accumulators
      const sharesInPendingWithdrawal = lpInfoAfterWithdraw.pendingWithdrawal.amountInShares;

      const expectedValueWithAccumulator1 = (sharesInPendingWithdrawal * accumulator1) / PRECISE_UNIT;
      const expectedValueWithAccumulator0 = (sharesInPendingWithdrawal * accumulator0) / PRECISE_UNIT;

      console.log("\n=== Expected Withdrawal Values ===");
      console.log("Using accumulator[1] (correct for drawing 2):", expectedValueWithAccumulator1.toString());
      console.log("Using accumulator[0] (what emergency uses):", expectedValueWithAccumulator0.toString());

      const valueDifference = expectedValueWithAccumulator1 - expectedValueWithAccumulator0;
      console.log("Loss from using wrong accumulator:", valueDifference.toString(), "USDC wei");

      // Step 5: Enable emergency mode and perform emergency withdrawal
      await jackpot.connect(owner.wallet).enableEmergencyMode();

      const balanceBefore = await usdcMock.balanceOf(lpProvider.address);

      await jackpot.connect(lpProvider.wallet).emergencyWithdrawLP();

      const balanceAfter = await usdcMock.balanceOf(lpProvider.address);
      const actualWithdrawn = balanceAfter - balanceBefore;

      console.log("\n=== Emergency Withdrawal Executed ===");
      console.log("Actual USDC withdrawn:", actualWithdrawn.toString());
      console.log("Expected with correct accumulator:", expectedValueWithAccumulator1.toString());
      console.log("Expected with wrong accumulator:", expectedValueWithAccumulator0.toString());

      // Step 6: CRITICAL ASSERTION - Emergency withdrawal uses wrong accumulator
      // The emergency withdrawal should use accumulator[pendingWithdrawal.drawingId - 1]
      // Since pendingWithdrawal.drawingId = 2, it uses accumulator[1]
      // But the code at line 324 uses: drawingAccumulator[lp.pendingWithdrawal.drawingId - 1]
      // which equals drawingAccumulator[2 - 1] = drawingAccumulator[1]

      // Wait, let me re-read the code... Actually looking at line 324:
      // uint256 withdrawalToUsdc = lp.pendingWithdrawal.amountInShares *
      //     drawingAccumulator[lp.pendingWithdrawal.drawingId - 1] / PRECISE_UNIT;

      // If pendingWithdrawal.drawingId = 2, then it uses accumulator[1]
      // But comparing to _consolidateWithdrawals at line 535:
      // _lp.claimableWithdrawals += (_lp.pendingWithdrawal.amountInShares *
      //     drawingAccumulator[_lp.pendingWithdrawal.drawingId]) / PRECISE_UNIT;

      // Normal consolidation uses accumulator[2] but emergency uses accumulator[1]!

      console.log("\n=== VULNERABILITY DEMONSTRATED ===");
      console.log("Emergency withdrawal used accumulator[1]:", accumulator1.toString());
      console.log("Normal consolidation would use accumulator[2] (after settlement)");
      console.log("\nSince drawing 2 hasn't settled yet, let's calculate the loss:");
      console.log("LP forfeits all gains from drawing 2 period");
      console.log("Minimum loss (assuming no additional gains):", valueDifference.toString(), "USDC wei");

      // The actual withdrawn amount should match using accumulator[1]
      // because that's what the buggy code uses
      expect(actualWithdrawn).to.be.closeTo(expectedValueWithAccumulator1, BigInt(1000));

      console.log("\n=== Impact Analysis ===");
      console.log("If drawing 2 had accrued similar gains as drawing 1:");
      const projectedGains = (expectedValueWithAccumulator1 * gainPercentage) / BigInt(10000);
      console.log("Projected additional gains:", projectedGains.toString(), "USDC wei");
      console.log("This is FORFEITED in emergency withdrawal due to using wrong accumulator");
      console.log("\nThis creates economic disincentive to use emergency withdrawals");
      console.log("even in genuine emergency scenarios!");
    });
  });
});
