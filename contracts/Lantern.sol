// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint8, euint64, externalEuint8} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";

/// @title Lantern: an encrypted treasure hunt through a forest at night
/// @notice Two crews sneak through a 7x7 forest. Onchain randomness buries one treasure at a secret
/// spot around the old shrine in the middle. Each round your private report tells you how far you are
/// from it; stand on the spot to dig it up, then carry it back to your camp to win the pot. Positions,
/// orders, the treasure's spot, who carries it, scans, decoys and tackle dice are all encrypted onchain
/// with Zama FHE. Each player can decrypt only their own report.
///
/// Board: x and y in [0, 7). Cells where both x and y are odd are thickets (impassable), except the
/// shrine at (3, 3) in the middle, which is open ground.
/// Distances are Chebyshev (a move of 1 reaches the 8 surrounding cells).
/// Districts: 0 = Lakeside (NW), 1 = Pinewood (NE), 2 = Mossy Hollow (SW), 3 = Ridge (SE).
/// Crew 0 camps at (0, 6) in Mossy Hollow; crew 1 at (6, 0) in Pinewood.
/// The treasure is buried on one of the 8 open cells around the shrine at (3, 3).
///
/// A round: both players seal an encrypted move (up to 2 cells, 1 while carrying the treasure) and
/// one encrypted action (none, scan, tackle, decoy). Each move is applied when it is sealed, and the
/// second seal resolves the round (tackles, scans, sightings, extraction). Nobody can react to the
/// other's order. The round's public outcome (game status and, every second round, the treasure
/// beacon) is published with a KMS decryption proof in the next transaction. When the game ends,
/// the whole hidden history becomes publicly decryptable for a verified replay.
contract Lantern is ZamaEthereumConfig {
    // ---------------------------------------------------------------- constants

    uint8 public constant SIZE = 7;
    uint8 public constant SPOTS = 5;
    uint8 public constant MAX_ROUNDS = 10;
    uint8 public constant SPEED = 2;
    uint8 public constant CARRY_SPEED = 1;
    uint8 public constant SIGHT = 2;
    uint8 public constant DECOYS = 2;
    uint8 public constant DECOY_ROUNDS = 3;
    uint8 public constant MAX_STRIKES = 2;
    /// @dev 1 cUSDC (6 decimals).
    uint64 public constant STAKE = 1_000_000;
    uint64 public constant TURN_TIMEOUT = 90 seconds;

    uint8 public constant ACT_NONE = 0;
    uint8 public constant ACT_SCAN = 1;
    uint8 public constant ACT_TACKLE = 2;
    uint8 public constant ACT_DECOY = 3;

    /// @dev Encrypted "nobody holds the treasure yet" value of `holder`; otherwise crew index + 1.
    uint8 internal constant IN_VAULT = 0;
    /// @dev Public round status: 0 running, 1 crew 0 extracted, 2 crew 1 extracted, 3 draw.
    uint8 internal constant STATUS_RUNNING = 0;
    uint8 internal constant STATUS_DRAW = 3;
    uint8 internal constant UNSEEN = 255;

    // ---------------------------------------------------------------- types

    enum Phase {
        None,
        Open, // waiting for a second player
        Playing, // both players seal orders for the current round
        Finished
    }

    enum EndReason {
        None,
        Extracted,
        Draw,
        Forfeit,
        Cancelled
    }

    /// @notice Everything a crew may decrypt about the current round. Allowed to that crew only.
    struct Report {
        euint8 x;
        euint8 y;
        ebool carrying;
        euint8 seeX; // opponent's cell if within SIGHT, else 255
        euint8 seeY;
        ebool seeCarrying; // opponent carries the treasure (only true when seen)
        euint8 scan; // 0 = no scan, else your distance to the opponent + 1 (a live decoy fakes it)
        euint8 chest; // 0 = nothing, 1 = you dug the spot but it was already taken, 2 = you dug up the treasure
        euint8 tackle; // 0 = no contest, 1 = you won, 2 = you lost
        euint8 myRoll; // dice of the last contest (0 if none)
        euint8 theirRoll;
        euint8 decoys; // decoys left
        euint8 near; // distance (Chebyshev) from you to the treasure's spot
    }

    struct Crew {
        address player;
        euint8 action; // sealed action for the current round
        euint8 decoyX; // where the decoy was planted: scans and the beacon point here while it lives
        euint8 decoyY;
        euint8 decoyTtl;
        euint64 staked;
        uint8 strikes; // missed deadlines
        bool sealed_; // sealed orders for the current round
    }

    struct Game {
        Phase phase;
        uint8 round;
        uint64 deadline;
        address winner;
        EndReason endReason;
        euint8 treasureX; // the buried treasure's spot (random, secret)
        euint8 treasureY;
        euint8 holder; // IN_VAULT, or crew index + 1
        euint64 pot;
        // Public outcome of the last resolved round, awaiting its decryption proof
        bool revealPending;
        euint8 pendingStatus;
        euint8 pendingBeacon; // 0 = no beacon, 1..4 = district + 1 of the treasure, 5 = still in the vault
        uint8 lastBeacon; // last published beacon
        uint8 lastBeaconRound;
    }

    // ---------------------------------------------------------------- storage

    IERC7984 public immutable token;
    uint256 public gameCount;
    mapping(uint256 => Game) internal _games;
    mapping(uint256 => Crew[2]) internal _crews;
    mapping(uint256 => Report[2]) internal _reports;

    /// @dev Hidden history for the replay: per crew, one entry per round (index 0 = start).
    mapping(uint256 => mapping(uint256 => euint8[])) internal _trailX;
    mapping(uint256 => mapping(uint256 => euint8[])) internal _trailY;
    mapping(uint256 => mapping(uint256 => euint8[])) internal _trailAction;
    /// @dev Per round: both crews' tackle dice and the holder after the round.
    mapping(uint256 => euint8[]) internal _rolls0;
    mapping(uint256 => euint8[]) internal _rolls1;
    mapping(uint256 => euint8[]) internal _holders;

    // ---------------------------------------------------------------- events

    event GameCreated(uint256 indexed gameId, address indexed creator);
    event GameJoined(uint256 indexed gameId, address indexed crew0, address indexed crew1);
    /// @notice `crew` sealed encrypted orders for `round` (nothing about them is public).
    event OrdersSealed(uint256 indexed gameId, uint8 round, uint8 crew);
    /// @notice `round` was resolved; its public outcome handles are now decryptable by anyone.
    event RoundResolved(uint256 indexed gameId, uint8 round, bytes32 status, bytes32 beacon);
    /// @notice The verified public outcome of `round`.
    event RoundRevealed(uint256 indexed gameId, uint8 round, uint8 status, uint8 beacon);
    event Strike(uint256 indexed gameId, uint8 round, uint8 crew, uint8 strikes);
    event GameFinished(uint256 indexed gameId, address indexed winner, EndReason reason);

    // ---------------------------------------------------------------- errors

    error WrongPhase();
    error NotAPlayer();
    error AlreadySealed();
    error CannotJoinOwnGame();
    error DeadlineNotReached();
    error DeadlinePassed();
    error NothingToReveal();

    constructor(IERC7984 token_) {
        token = token_;
    }

    // ================================================================ lobby

    /// @notice Open a new game as crew 0 and stake `STAKE` cUSDC. The caller must have made this
    /// contract an operator on the token (`token.setOperator(lantern, until)`).
    function createGame() external returns (uint256 gameId) {
        gameId = ++gameCount;
        Game storage g = _games[gameId];
        g.phase = Phase.Open;
        g.pot = FHE.asEuint64(0);
        _crews[gameId][0].player = msg.sender;
        _crews[gameId][0].staked = _collect(g, msg.sender);
        emit GameCreated(gameId, msg.sender);
    }

    /// @notice Join an open game as crew 1 and stake `STAKE` cUSDC. Onchain randomness buries the
    /// treasure; nobody can read where.
    function joinGame(uint256 gameId) external {
        Game storage g = _games[gameId];
        if (g.phase != Phase.Open) revert WrongPhase();
        Crew[2] storage c = _crews[gameId];
        if (msg.sender == c[0].player) revert CannotJoinOwnGame();
        c[1].player = msg.sender;
        c[1].staked = _collect(g, msg.sender);

        // 16 random bits reduced mod 5: every spot within 1/65536 of exactly 1 in 5.
        euint8 spot = FHE.asEuint8(FHE.rem(FHE.randEuint16(), SPOTS));
        euint8 tx_ = FHE.asEuint8(0);
        euint8 ty_ = FHE.asEuint8(0);
        for (uint8 i = 0; i < SPOTS; i++) {
            (uint8 sx, uint8 sy) = treasureSpot(i);
            ebool pick = FHE.eq(spot, i);
            tx_ = FHE.select(pick, FHE.asEuint8(sx), tx_);
            ty_ = FHE.select(pick, FHE.asEuint8(sy), ty_);
        }
        g.treasureX = tx_;
        g.treasureY = ty_;
        g.holder = FHE.asEuint8(IN_VAULT);
        FHE.allowThis(g.treasureX);
        FHE.allowThis(g.treasureY);
        FHE.allowThis(g.holder);

        for (uint8 i = 0; i < 2; i++) {
            (uint8 hx, uint8 hy) = home(i);
            Report storage r = _reports[gameId][i];
            r.x = FHE.asEuint8(hx);
            r.y = FHE.asEuint8(hy);
            r.carrying = FHE.asEbool(false);
            r.seeX = FHE.asEuint8(UNSEEN);
            r.seeY = FHE.asEuint8(UNSEEN);
            r.seeCarrying = FHE.asEbool(false);
            r.scan = FHE.asEuint8(0);
            r.chest = FHE.asEuint8(0);
            r.tackle = FHE.asEuint8(0);
            r.myRoll = FHE.asEuint8(0);
            r.theirRoll = FHE.asEuint8(0);
            r.decoys = FHE.asEuint8(DECOYS);
            r.near = _dist(r.x, r.y, g.treasureX, g.treasureY);
            c[i].decoyX = FHE.asEuint8(0);
            c[i].decoyY = FHE.asEuint8(0);
            c[i].decoyTtl = FHE.asEuint8(0);
            FHE.allowThis(c[i].decoyX);
            FHE.allowThis(c[i].decoyY);
            FHE.allowThis(c[i].decoyTtl);
            _shareReport(gameId, i);
            _trailX[gameId][i].push(r.x);
            _trailY[gameId][i].push(r.y);
            _trailAction[gameId][i].push(FHE.asEuint8(ACT_NONE));
        }

        g.phase = Phase.Playing;
        g.round = 1;
        g.deadline = uint64(block.timestamp) + TURN_TIMEOUT;
        emit GameJoined(gameId, c[0].player, c[1].player);
    }

    /// @notice Cancel a game nobody joined yet and get the stake back.
    function cancelGame(uint256 gameId) external {
        Game storage g = _games[gameId];
        if (g.phase != Phase.Open) revert WrongPhase();
        if (msg.sender != _crews[gameId][0].player) revert NotAPlayer();
        _finish(gameId, msg.sender, EndReason.Cancelled);
    }

    // ================================================================ play

    /// @notice Seal this round's orders. Both the target cell and the action are encrypted.
    /// An illegal move (too far, off the map, into a building) silently becomes "stay": the contract
    /// never reverts on a secret, so nothing leaks. Landing on the treasure's spot digs it up.
    /// @param encX / encY  target cell (up to `SPEED` away, `CARRY_SPEED` while carrying).
    /// @param encAction  0 none, 1 scan, 2 tackle, 3 decoy.
    /// @param revealCleartexts / revealProof  KMS public decryption of the last round's outcome
    /// (see `getPendingHandles`), required by the first order of a round; empty bytes otherwise.
    function sealOrders(
        uint256 gameId,
        externalEuint8 encX,
        externalEuint8 encY,
        externalEuint8 encAction,
        bytes calldata proof,
        bytes calldata revealCleartexts,
        bytes calldata revealProof
    ) external {
        Game storage g = _games[gameId];
        if (g.phase != Phase.Playing) revert WrongPhase();
        if (g.revealPending && _applyReveal(gameId, g, revealCleartexts, revealProof)) return;
        if (block.timestamp > g.deadline) revert DeadlinePassed();
        uint8 me = _crewOf(gameId, msg.sender);
        Crew storage crew = _crews[gameId][me];
        if (crew.sealed_) revert AlreadySealed();

        euint8 x = FHE.fromExternal(encX, proof);
        euint8 y = FHE.fromExternal(encY, proof);
        euint8 action = FHE.fromExternal(encAction, proof);
        _move(gameId, g, me, x, y, action);

        crew.sealed_ = true;
        emit OrdersSealed(gameId, g.round, me);
        if (_crews[gameId][1 - me].sealed_) _resolve(gameId, g);
    }

    /// @notice Anyone can publish the KMS-verified outcome of the last round (for example to claim
    /// an extraction right away).
    function revealRound(uint256 gameId, bytes calldata cleartexts, bytes calldata decryptionProof) external {
        Game storage g = _games[gameId];
        if (g.phase != Phase.Playing || !g.revealPending) revert NothingToReveal();
        _applyReveal(gameId, g, cleartexts, decryptionProof);
    }

    /// @notice After the deadline, anyone can move the game on: a crew that did not seal its orders
    /// stays put with no action and gets a strike. `MAX_STRIKES` strikes forfeit the game.
    function claimTimeout(uint256 gameId, bytes calldata revealCleartexts, bytes calldata revealProof) external {
        Game storage g = _games[gameId];
        if (g.phase != Phase.Playing) revert WrongPhase();
        if (g.revealPending && _applyReveal(gameId, g, revealCleartexts, revealProof)) return;
        if (block.timestamp <= g.deadline) revert DeadlineNotReached();

        Crew[2] storage c = _crews[gameId];
        for (uint8 i = 0; i < 2; i++) {
            if (c[i].sealed_) continue;
            c[i].strikes += 1;
            c[i].action = FHE.asEuint8(ACT_NONE);
            FHE.allowThis(c[i].action);
            c[i].sealed_ = true;
            emit Strike(gameId, g.round, i, c[i].strikes);
        }
        bool out0 = c[0].strikes >= MAX_STRIKES;
        bool out1 = c[1].strikes >= MAX_STRIKES;
        if (out0 && out1) return _finish(gameId, address(0), EndReason.Draw);
        if (out0) return _finish(gameId, c[1].player, EndReason.Forfeit);
        if (out1) return _finish(gameId, c[0].player, EndReason.Forfeit);
        _resolve(gameId, g);
    }

    // ================================================================ views

    struct GameView {
        address crew0;
        address crew1;
        Phase phase;
        uint8 round;
        uint64 deadline;
        bool sealed0;
        bool sealed1;
        uint8 strikes0;
        uint8 strikes1;
        bool revealPending;
        uint8 lastBeacon;
        uint8 lastBeaconRound;
        address winner;
        EndReason endReason;
    }

    function getGame(uint256 gameId) external view returns (GameView memory v) {
        Game storage g = _games[gameId];
        Crew[2] storage c = _crews[gameId];
        v = GameView({
            crew0: c[0].player,
            crew1: c[1].player,
            phase: g.phase,
            round: g.round,
            deadline: g.deadline,
            sealed0: c[0].sealed_,
            sealed1: c[1].sealed_,
            strikes0: c[0].strikes,
            strikes1: c[1].strikes,
            revealPending: g.revealPending,
            lastBeacon: g.lastBeacon,
            lastBeaconRound: g.lastBeaconRound,
            winner: g.winner,
            endReason: g.endReason
        });
    }

    /// @notice A crew's private report, in this order: x, y, carrying, seeX, seeY, seeCarrying,
    /// scan, chest (dig result), tackle, myRoll, theirRoll, decoys, near. Only that crew can decrypt it.
    function getReportHandles(uint256 gameId, uint8 crew) external view returns (bytes32[13] memory h) {
        Report storage r = _reports[gameId][crew];
        h = [
            FHE.toBytes32(r.x),
            FHE.toBytes32(r.y),
            FHE.toBytes32(r.carrying),
            FHE.toBytes32(r.seeX),
            FHE.toBytes32(r.seeY),
            FHE.toBytes32(r.seeCarrying),
            FHE.toBytes32(r.scan),
            FHE.toBytes32(r.chest),
            FHE.toBytes32(r.tackle),
            FHE.toBytes32(r.myRoll),
            FHE.toBytes32(r.theirRoll),
            FHE.toBytes32(r.decoys),
            FHE.toBytes32(r.near)
        ];
    }

    /// @notice The last round's public outcome handles, in the order `revealRound` expects: status, beacon.
    function getPendingHandles(uint256 gameId) external view returns (bytes32[] memory handles) {
        Game storage g = _games[gameId];
        handles = new bytes32[](2);
        handles[0] = FHE.toBytes32(g.pendingStatus);
        handles[1] = FHE.toBytes32(g.pendingBeacon);
    }

    /// @notice Everything that was hidden, in replay order. Publicly decryptable once the game is over.
    /// trails: per crew, entry 0 is the hideout and entry r is the end of round r.
    function getReplayHandles(
        uint256 gameId
    )
        external
        view
        returns (
            bytes32[] memory x0,
            bytes32[] memory y0,
            bytes32[] memory a0,
            bytes32[] memory x1,
            bytes32[] memory y1,
            bytes32[] memory a1,
            bytes32[] memory rolls0,
            bytes32[] memory rolls1,
            bytes32[] memory holders,
            bytes32 treasureX,
            bytes32 treasureY
        )
    {
        (x0, y0, a0) = _trailHandles(gameId, 0);
        (x1, y1, a1) = _trailHandles(gameId, 1);
        uint256 n = _rolls0[gameId].length;
        rolls0 = new bytes32[](n);
        rolls1 = new bytes32[](n);
        holders = new bytes32[](n);
        for (uint256 i = 0; i < n; i++) {
            rolls0[i] = FHE.toBytes32(_rolls0[gameId][i]);
            rolls1[i] = FHE.toBytes32(_rolls1[gameId][i]);
            holders[i] = FHE.toBytes32(_holders[gameId][i]);
        }
        treasureX = FHE.toBytes32(_games[gameId].treasureX);
        treasureY = FHE.toBytes32(_games[gameId].treasureY);
    }

    /// @notice Check a replay's cleartexts against the KMS signatures without sending a transaction.
    function verifyReplay(
        bytes32[] calldata handles,
        bytes calldata cleartexts,
        bytes calldata decryptionProof
    ) external view returns (bool) {
        return FHE.isPublicDecryptionResultValid(handles, cleartexts, decryptionProof);
    }

    /// @notice Crew hideouts.
    function home(uint8 crew) public pure returns (uint8 x, uint8 y) {
        return crew == 0 ? (0, 6) : (6, 0);
    }

    /// @notice The 5 cells where the treasure can be buried, a plus around the shrine:
    ///         D3, C4, the shrine D4, E4, D5. Each camp is 3 steps from three of them and 4 from two.
    function treasureSpot(uint8 i) public pure returns (uint8 x, uint8 y) {
        uint8[5] memory xs = [3, 2, 3, 4, 3];
        uint8[5] memory ys = [2, 3, 3, 3, 4];
        return (xs[i], ys[i]);
    }

    // ================================================================ internals: a round

    /// @dev Apply one crew's sealed move, dig if it lands on the treasure's spot, and plant a decoy if asked.
    function _move(uint256 gameId, Game storage g, uint8 me, euint8 x, euint8 y, euint8 action) internal {
        Report storage r = _reports[gameId][me];
        Crew storage crew = _crews[gameId][me];
        euint8 mine = FHE.asEuint8(me + 1);
        ebool carrying = FHE.eq(g.holder, mine);

        euint8 speed = FHE.select(carrying, FHE.asEuint8(CARRY_SPEED), FHE.asEuint8(SPEED));
        ebool legal = FHE.and(_isStreet(x, y), FHE.le(_dist(x, y, r.x, r.y), speed));
        r.x = FHE.select(legal, x, r.x);
        r.y = FHE.select(legal, y, r.y);

        // Dig: standing on the treasure's spot while it's still buried takes it.
        ebool onSpot = FHE.and(FHE.eq(r.x, g.treasureX), FHE.eq(r.y, g.treasureY));
        ebool takes = FHE.and(onSpot, FHE.eq(g.holder, IN_VAULT));
        g.holder = FHE.select(takes, mine, g.holder);
        FHE.allowThis(g.holder);
        r.chest = FHE.select(takes, FHE.asEuint8(2), FHE.select(onSpot, FHE.asEuint8(1), FHE.asEuint8(0)));

        // Decoy: plant a false signal on this cell for a few rounds; walk away and scans point here.
        ebool decoy = FHE.and(FHE.eq(action, ACT_DECOY), FHE.gt(r.decoys, 0));
        r.decoys = FHE.sub(r.decoys, FHE.asEuint8(decoy));
        crew.decoyX = FHE.select(decoy, r.x, crew.decoyX);
        crew.decoyY = FHE.select(decoy, r.y, crew.decoyY);
        crew.decoyTtl = FHE.select(decoy, FHE.asEuint8(DECOY_ROUNDS), crew.decoyTtl);
        FHE.allowThis(crew.decoyX);
        FHE.allowThis(crew.decoyY);
        FHE.allowThis(crew.decoyTtl);

        crew.action = action;
        FHE.allowThis(action);
        _shareReport(gameId, me);
    }

    /// @dev Both crews have moved: settle tackles, scans, sightings, the beacon and extraction.
    function _resolve(uint256 gameId, Game storage g) internal {
        Report storage r0 = _reports[gameId][0];
        Report storage r1 = _reports[gameId][1];
        Crew[2] storage c = _crews[gameId];

        // 1. Tackle: if either crew tackles while the two are within 1 cell, both roll a d6
        //    (onchain randomness) and the higher roll wins, ties go to nobody. Only a crew that
        //    tackled can win. The winner takes the treasure from a carrier, or sends a non-carrier
        //    back to their hideout.
        ebool t0 = FHE.eq(c[0].action, ACT_TACKLE);
        ebool t1 = FHE.eq(c[1].action, ACT_TACKLE);
        ebool contest = FHE.and(FHE.or(t0, t1), FHE.le(_dist(r0.x, r0.y, r1.x, r1.y), 1));
        euint8 roll0 = FHE.select(contest, _d6(), FHE.asEuint8(0));
        euint8 roll1 = FHE.select(contest, _d6(), FHE.asEuint8(0));
        ebool win0 = FHE.and(FHE.and(contest, t0), FHE.gt(roll0, roll1));
        ebool win1 = FHE.and(FHE.and(contest, t1), FHE.gt(roll1, roll0));
        _settleTackle(gameId, g, win0, 1);
        _settleTackle(gameId, g, win1, 0);
        r0.tackle = FHE.select(win0, FHE.asEuint8(1), FHE.select(win1, FHE.asEuint8(2), FHE.asEuint8(0)));
        r1.tackle = FHE.select(win1, FHE.asEuint8(1), FHE.select(win0, FHE.asEuint8(2), FHE.asEuint8(0)));
        r0.myRoll = roll0;
        r0.theirRoll = roll1;
        r1.myRoll = roll1;
        r1.theirRoll = roll0;

        // 2. Who carries the treasure now, and what each crew can see.
        r0.carrying = FHE.eq(g.holder, 1);
        r1.carrying = FHE.eq(g.holder, 2);
        // Where each crew appears to scans and the beacon: its decoy's cell while one is live.
        euint8[2] memory ax;
        euint8[2] memory ay;
        euint8[2] memory signal; // the district each crew appears in
        for (uint8 i = 0; i < 2; i++) {
            Report storage me = _reports[gameId][i];
            ebool live = FHE.gt(c[i].decoyTtl, 0);
            ax[i] = FHE.select(live, c[i].decoyX, me.x);
            ay[i] = FHE.select(live, c[i].decoyY, me.y);
            signal[i] = _district(ax[i], ay[i]);
        }
        ebool visible = FHE.le(_dist(r0.x, r0.y, r1.x, r1.y), SIGHT);
        _see(r0, r1, visible, c[0].action, ax[1], ay[1]);
        _see(r1, r0, visible, c[1].action, ax[0], ay[0]);

        // 3. Extraction: the carrier standing on their own hideout wins.
        (uint8 h0x, uint8 h0y) = home(0);
        (uint8 h1x, uint8 h1y) = home(1);
        ebool out0 = FHE.and(r0.carrying, _onPoint(r0.x, r0.y, h0x, h0y));
        ebool out1 = FHE.and(r1.carrying, _onPoint(r1.x, r1.y, h1x, h1y));
        euint8 otherwise = FHE.asEuint8(g.round >= MAX_ROUNDS ? STATUS_DRAW : STATUS_RUNNING);
        euint8 status = FHE.select(out0, FHE.asEuint8(1), FHE.select(out1, FHE.asEuint8(2), otherwise));

        // 4. Beacon, every second round: the district the treasure appears in (5 if still buried).
        euint8 beacon = FHE.asEuint8(0);
        if (g.round % 2 == 0) {
            beacon = FHE.select(
                FHE.eq(g.holder, IN_VAULT),
                FHE.asEuint8(5),
                FHE.add(FHE.select(FHE.eq(g.holder, 1), signal[0], signal[1]), 1)
            );
        }

        // 5. Decoys burn down; history for the replay; reports to their owners.
        for (uint8 i = 0; i < 2; i++) {
            c[i].decoyTtl = FHE.select(FHE.gt(c[i].decoyTtl, 0), FHE.sub(c[i].decoyTtl, 1), c[i].decoyTtl);
            FHE.allowThis(c[i].decoyTtl);
            Report storage me = _reports[gameId][i];
            me.near = _dist(me.x, me.y, g.treasureX, g.treasureY);
            _trailX[gameId][i].push(me.x);
            _trailY[gameId][i].push(me.y);
            _trailAction[gameId][i].push(c[i].action);
            _shareReport(gameId, i);
            c[i].sealed_ = false;
        }
        FHE.allowThis(roll0);
        FHE.allowThis(roll1);
        _rolls0[gameId].push(roll0);
        _rolls1[gameId].push(roll1);
        _holders[gameId].push(g.holder);

        g.pendingStatus = FHE.makePubliclyDecryptable(status);
        g.pendingBeacon = FHE.makePubliclyDecryptable(beacon);
        FHE.allowThis(g.pendingStatus);
        FHE.allowThis(g.pendingBeacon);
        g.revealPending = true;
        g.deadline = uint64(block.timestamp) + TURN_TIMEOUT;
        emit RoundResolved(gameId, g.round, FHE.toBytes32(status), FHE.toBytes32(beacon));
    }

    /// @dev `winner` won a tackle against crew `loser`: take the treasure, or send the loser home.
    function _settleTackle(uint256 gameId, Game storage g, ebool won, uint8 loser) internal {
        ebool loserCarries = FHE.eq(g.holder, loser + 1);
        g.holder = FHE.select(FHE.and(won, loserCarries), FHE.asEuint8(2 - loser), g.holder);
        FHE.allowThis(g.holder);
        ebool sendHome = FHE.and(won, FHE.not(loserCarries));
        Report storage r = _reports[gameId][loser];
        (uint8 hx, uint8 hy) = home(loser);
        r.x = FHE.select(sendHome, FHE.asEuint8(hx), r.x);
        r.y = FHE.select(sendHome, FHE.asEuint8(hy), r.y);
    }

    /// @dev Fill `me`'s view of `them`: exact cell when in sight, and if `me` scanned, the distance to
    ///      where `them` appears to be (`tx`, `ty`: their real cell, or their decoy's while it lives).
    function _see(Report storage me, Report storage them, ebool visible, euint8 action, euint8 tx, euint8 ty) internal {
        me.seeX = FHE.select(visible, them.x, FHE.asEuint8(UNSEEN));
        me.seeY = FHE.select(visible, them.y, FHE.asEuint8(UNSEEN));
        me.seeCarrying = FHE.and(visible, them.carrying);
        me.scan = FHE.select(FHE.eq(action, ACT_SCAN), FHE.add(_dist(me.x, me.y, tx, ty), 1), FHE.asEuint8(0));
    }

    function _applyReveal(
        uint256 gameId,
        Game storage g,
        bytes calldata cleartexts,
        bytes calldata decryptionProof
    ) internal returns (bool ended) {
        bytes32[] memory handles = new bytes32[](2);
        handles[0] = FHE.toBytes32(g.pendingStatus);
        handles[1] = FHE.toBytes32(g.pendingBeacon);
        FHE.checkSignatures(handles, cleartexts, decryptionProof);
        (uint8 status, uint8 beacon) = abi.decode(cleartexts, (uint8, uint8));
        g.revealPending = false;
        if (beacon != 0) {
            g.lastBeacon = beacon;
            g.lastBeaconRound = g.round;
        }
        emit RoundRevealed(gameId, g.round, status, beacon);

        Crew[2] storage c = _crews[gameId];
        if (status == 1 || status == 2) {
            _finish(gameId, c[status - 1].player, EndReason.Extracted);
            return true;
        }
        if (status == STATUS_DRAW) {
            _finish(gameId, address(0), EndReason.Draw);
            return true;
        }
        g.round += 1;
        return false;
    }

    function _finish(uint256 gameId, address winner, EndReason reason) internal {
        Game storage g = _games[gameId];
        Crew[2] storage c = _crews[gameId];
        g.phase = Phase.Finished;
        g.winner = winner;
        g.endReason = reason;
        g.revealPending = false;

        if (winner != address(0)) {
            // The winner takes the whole encrypted pot.
            FHE.allowTransient(g.pot, address(token));
            token.confidentialTransfer(winner, g.pot);
        } else {
            // A draw refunds what each crew actually staked.
            for (uint8 i = 0; i < 2; i++) {
                FHE.allowTransient(c[i].staked, address(token));
                token.confidentialTransfer(c[i].player, c[i].staked);
            }
        }

        // Lift the fog: every hidden value becomes publicly decryptable for the replay.
        emit GameFinished(gameId, winner, reason);
        if (reason == EndReason.Cancelled) return;
        for (uint8 i = 0; i < 2; i++) {
            uint256 n = _trailX[gameId][i].length;
            for (uint256 k = 0; k < n; k++) {
                FHE.makePubliclyDecryptable(_trailX[gameId][i][k]);
                FHE.makePubliclyDecryptable(_trailY[gameId][i][k]);
                FHE.makePubliclyDecryptable(_trailAction[gameId][i][k]);
            }
        }
        uint256 rounds = _rolls0[gameId].length;
        for (uint256 k = 0; k < rounds; k++) {
            FHE.makePubliclyDecryptable(_rolls0[gameId][k]);
            FHE.makePubliclyDecryptable(_rolls1[gameId][k]);
            FHE.makePubliclyDecryptable(_holders[gameId][k]);
        }
        FHE.makePubliclyDecryptable(g.treasureX);
        FHE.makePubliclyDecryptable(g.treasureY);
    }

    // ================================================================ internals: helpers

    /// @dev Pull `STAKE` cUSDC from `from` into the pot. Returns what was actually transferred
    /// (ERC-7984 transfers 0 instead of reverting when the balance is too low).
    function _collect(Game storage g, address from) internal returns (euint64 paid) {
        euint64 amount = FHE.asEuint64(STAKE);
        FHE.allowTransient(amount, address(token));
        paid = token.confidentialTransferFrom(from, address(this), amount);
        FHE.allowThis(paid);
        g.pot = FHE.add(g.pot, paid);
        FHE.allowThis(g.pot);
    }

    function _shareReport(uint256 gameId, uint8 i) internal {
        Report storage r = _reports[gameId][i];
        address p = _crews[gameId][i].player;
        euint8[11] memory u = [r.x, r.y, r.seeX, r.seeY, r.scan, r.chest, r.tackle, r.myRoll, r.theirRoll, r.decoys, r.near];
        for (uint256 k = 0; k < u.length; k++) {
            FHE.allowThis(u[k]);
            FHE.allow(u[k], p);
        }
        FHE.allowThis(r.carrying);
        FHE.allow(r.carrying, p);
        FHE.allowThis(r.seeCarrying);
        FHE.allow(r.seeCarrying, p);
    }

    function _trailHandles(
        uint256 gameId,
        uint8 i
    ) internal view returns (bytes32[] memory xs, bytes32[] memory ys, bytes32[] memory acts) {
        uint256 n = _trailX[gameId][i].length;
        xs = new bytes32[](n);
        ys = new bytes32[](n);
        acts = new bytes32[](n);
        for (uint256 k = 0; k < n; k++) {
            xs[k] = FHE.toBytes32(_trailX[gameId][i][k]);
            ys[k] = FHE.toBytes32(_trailY[gameId][i][k]);
            acts[k] = FHE.toBytes32(_trailAction[gameId][i][k]);
        }
    }

    function _crewOf(uint256 gameId, address who) internal view returns (uint8) {
        Crew[2] storage c = _crews[gameId];
        if (who == c[0].player) return 0;
        if (who == c[1].player) return 1;
        revert NotAPlayer();
    }

    /// @dev A fair d6 from onchain randomness: 1..6.
    function _d6() internal returns (euint8) {
        return FHE.add(FHE.rem(FHE.randEuint8(), 6), 1);
    }

    /// @dev District: west/east by x >= 4, north/south by y >= 4 (x >> 2 is 1 exactly for 4..6).
    function _district(euint8 x, euint8 y) internal returns (euint8) {
        return FHE.or(FHE.shr(x, 2), FHE.shl(FHE.shr(y, 2), 1));
    }

    /// @dev In bounds and not a thicket (the shrine at (3, 3) is walkable).
    function _isStreet(euint8 x, euint8 y) internal returns (ebool) {
        ebool inBounds = FHE.lt(FHE.max(x, y), SIZE);
        ebool thicket = FHE.eq(FHE.and(FHE.and(x, y), FHE.asEuint8(1)), FHE.asEuint8(1));
        ebool shrine = FHE.and(FHE.eq(x, 3), FHE.eq(y, 3));
        return FHE.and(inBounds, FHE.or(FHE.not(thicket), shrine));
    }

    function _dist(euint8 x1, euint8 y1, euint8 x2, euint8 y2) internal returns (euint8) {
        euint8 dx = FHE.sub(FHE.max(x1, x2), FHE.min(x1, x2));
        euint8 dy = FHE.sub(FHE.max(y1, y2), FHE.min(y1, y2));
        return FHE.max(dx, dy);
    }

    function _onPoint(euint8 x, euint8 y, uint8 px, uint8 py) internal returns (ebool) {
        return FHE.and(FHE.eq(x, px), FHE.eq(y, py));
    }
}
