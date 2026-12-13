// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint8, euint64, externalEuint8, externalEbool} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";

/// @title Lantern: a city chase where the Runner's trail is encrypted onchain
/// @notice Two players, two roles. The Runner moves through an 8x8 city with an encrypted position,
/// hunting for hidden caches before slipping out through a secret extraction point. The Hunter
/// commands two public agents and must corner the Runner using alarms, scans and deduction.
///
/// Board: x and y in [0, 8). Cells where both x and y are odd are buildings (impassable).
/// Districts: 0 = Docks (NW), 1 = Uptown (NE), 2 = Market (SW), 3 = Old Town (SE).
///
/// Turn loop (one transaction per player per turn):
///   Runner turn -> sighting/status become publicly decryptable
///   Hunter turn (carries the KMS proof for the Runner turn's public values) -> "caught" becomes public
///   Runner turn (carries the KMS proof for "caught") -> ...
/// When a game ends, the whole hidden history is made publicly decryptable so anyone can replay
/// and verify it against KMS signatures.
contract Lantern is ZamaEthereumConfig {
    // ---------------------------------------------------------------- constants

    uint8 public constant SIZE = 8;
    uint8 public constant CACHES = 3;
    uint8 public constant CACHES_TO_ESCAPE = 2;
    uint8 public constant MAX_ROUNDS = 15;
    uint8 public constant RUNNER_SPEED = 2;
    uint8 public constant SCAN_RANGE = 2;
    uint8 public constant MIN_START_DISTANCE = 3;
    /// @dev Alarm chance out of 256 on a normal turn and on a turn where a cache was looted.
    uint8 public constant ALARM_QUIET = 48; // ~19%
    uint8 public constant ALARM_LOOT = 160; // ~62%
    uint64 public constant STAKE = 50;
    uint64 public constant FLARE_COST = 20;
    uint64 public constant SCAN_COST = 10;
    uint64 public constant TURN_TIMEOUT = 10 minutes;
    uint8 public constant NO_SCAN = 255;

    uint8 internal constant STATUS_RUNNING = 0;
    uint8 internal constant STATUS_ESCAPED = 1;
    uint8 internal constant STATUS_CAUGHT = 2;

    // ---------------------------------------------------------------- types

    enum Phase {
        None,
        Open, // waiting for a second player
        RunnerPlace, // Runner secretly picks a start cell
        HunterTurn,
        RunnerTurn,
        Finished
    }

    enum EndReason {
        None,
        Escaped,
        Caught,
        OutOfTime,
        Timeout,
        Cancelled
    }

    struct Game {
        address runner;
        address hunter;
        address creator;
        Phase phase;
        uint8 round;
        uint64 deadline;
        // Hunter agents (public)
        uint8[2] ax;
        uint8[2] ay;
        // Runner state (encrypted, readable by the Runner only)
        euint8 rx;
        euint8 ry;
        euint8 found; // caches looted
        euint8 hint; // distance to the nearest unlooted cache (Chebyshev), 15 if none left
        euint8 exitX;
        euint8 exitY;
        // Caches (encrypted, readable by nobody until the game ends)
        euint8[3] cx;
        euint8[3] cy;
        ebool[3] looted;
        // Values awaiting public decryption
        bool runnerRevealPending;
        bool hunterRevealPending;
        ebool pendingSighted;
        euint8 pendingDistrict;
        euint8 pendingStatus;
        ebool pendingCaught;
        // Last public sighting
        bool lastSighted;
        uint8 lastDistrict;
        uint8 lastSightingRound;
        // Stakes and action fees
        euint64 pot;
        // Outcome
        address winner;
        EndReason endReason;
    }

    // ---------------------------------------------------------------- storage

    IERC7984 public immutable token;
    uint256 public gameCount;
    mapping(uint256 => Game) internal _games;

    /// @dev Encrypted history for the post-game replay, one entry per Runner action (placement included).
    mapping(uint256 => euint8[]) internal _trailX;
    mapping(uint256 => euint8[]) internal _trailY;
    mapping(uint256 => ebool[]) internal _trailFlare;
    mapping(uint256 => ebool[]) internal _trailAlarm;

    // ---------------------------------------------------------------- events

    event GameCreated(uint256 indexed gameId, address indexed creator, bool creatorIsRunner);
    event GameJoined(uint256 indexed gameId, address indexed runner, address indexed hunter);
    event RunnerPlaced(uint256 indexed gameId);
    event RunnerMoved(uint256 indexed gameId, uint8 round, bytes32 sighted, bytes32 district, bytes32 status);
    event Sighting(uint256 indexed gameId, uint8 round, bool sighted, uint8 district);
    event HunterMoved(uint256 indexed gameId, uint8 round, uint8[2] ax, uint8[2] ay, uint8 scanAgent, bytes32 caught);
    event ScanResult(uint256 indexed gameId, uint8 round, uint8 agent, bytes32 inRange);
    event GameFinished(uint256 indexed gameId, address indexed winner, EndReason reason);

    // ---------------------------------------------------------------- errors

    error WrongPhase();
    error NotYourTurn();
    error NotAPlayer();
    error CannotJoinOwnGame();
    error InvalidAgentMove();
    error InvalidScanAgent();
    error DeadlineNotReached();
    error NothingToReveal();

    constructor(IERC7984 token_) {
        token = token_;
    }

    // ================================================================ lobby

    /// @notice Open a new game and stake `STAKE` OIL. The caller must have set this contract as an
    /// operator on the token (`token.setOperator(lantern, until)`).
    /// @param asRunner true to play the Runner, false to play the Hunter.
    function createGame(bool asRunner) external returns (uint256 gameId) {
        gameId = ++gameCount;
        Game storage g = _games[gameId];
        g.creator = msg.sender;
        if (asRunner) g.runner = msg.sender;
        else g.hunter = msg.sender;
        g.phase = Phase.Open;
        g.pot = FHE.asEuint64(0);
        _collect(g, msg.sender, FHE.asEuint64(STAKE));
        emit GameCreated(gameId, msg.sender, asRunner);
    }

    /// @notice Join an open game in the remaining role and stake `STAKE` OIL. Hides the caches and
    /// the extraction point using onchain randomness.
    function joinGame(uint256 gameId) external {
        Game storage g = _games[gameId];
        if (g.phase != Phase.Open) revert WrongPhase();
        if (msg.sender == g.creator) revert CannotJoinOwnGame();
        if (g.runner == address(0)) g.runner = msg.sender;
        else g.hunter = msg.sender;

        _collect(g, msg.sender, FHE.asEuint64(STAKE));

        // Hunter agents start at police HQ in the middle of the city.
        g.ax = [3, 4];
        g.ay = [4, 3];

        for (uint256 i = 0; i < CACHES; i++) {
            (g.cx[i], g.cy[i]) = _randomStreetCell();
            g.looted[i] = FHE.asEbool(false);
            FHE.allowThis(g.cx[i]);
            FHE.allowThis(g.cy[i]);
            FHE.allowThis(g.looted[i]);
        }
        (g.exitX, g.exitY) = _randomStreetCell();
        FHE.allowThis(g.exitX);
        FHE.allowThis(g.exitY);
        FHE.allow(g.exitX, g.runner);
        FHE.allow(g.exitY, g.runner);

        g.phase = Phase.RunnerPlace;
        g.deadline = uint64(block.timestamp) + TURN_TIMEOUT;
        emit GameJoined(gameId, g.runner, g.hunter);
    }

    /// @notice Cancel a game nobody joined yet and get the stake back.
    function cancelGame(uint256 gameId) external {
        Game storage g = _games[gameId];
        if (g.phase != Phase.Open) revert WrongPhase();
        if (msg.sender != g.creator) revert NotAPlayer();
        _finish(gameId, g.creator, EndReason.Cancelled);
    }

    // ================================================================ runner

    /// @notice The Runner secretly chooses a start cell. It must be a street at least
    /// `MIN_START_DISTANCE` away from both agents; an invalid choice silently becomes (0, 0)
    /// so that nothing about the input leaks through a revert.
    function placeRunner(uint256 gameId, externalEuint8 encX, externalEuint8 encY, bytes calldata proof) external {
        Game storage g = _games[gameId];
        if (g.phase != Phase.RunnerPlace) revert WrongPhase();
        if (msg.sender != g.runner) revert NotYourTurn();

        euint8 x = FHE.fromExternal(encX, proof);
        euint8 y = FHE.fromExternal(encY, proof);

        ebool ok = FHE.and(_isStreet(x, y), FHE.ge(_distToPoint(x, y, g.ax[0], g.ay[0]), MIN_START_DISTANCE));
        ok = FHE.and(ok, FHE.ge(_distToPoint(x, y, g.ax[1], g.ay[1]), MIN_START_DISTANCE));
        g.rx = FHE.select(ok, x, FHE.asEuint8(0));
        g.ry = FHE.select(ok, y, FHE.asEuint8(0));
        g.found = FHE.asEuint8(0);

        _updateHint(g);
        _pushTrail(gameId, g.rx, g.ry, FHE.asEbool(false), FHE.asEbool(false));
        _shareRunnerState(g);

        g.round = 1;
        g.phase = Phase.HunterTurn;
        g.deadline = uint64(block.timestamp) + TURN_TIMEOUT;
        emit RunnerPlaced(gameId);
    }

    /// @notice The Runner's turn: move up to `RUNNER_SPEED` cells and optionally fire a flare (a fake
    /// sighting in a district of your choice). Every input is encrypted, including whether a flare
    /// was used, so all Runner turns look identical onchain.
    /// @param caughtCleartexts / caughtProof  KMS public decryption of the previous Hunter turn's
    /// "caught" flag. Pass empty bytes on the first move.
    function runnerMove(
        uint256 gameId,
        externalEuint8 encX,
        externalEuint8 encY,
        externalEbool encFlare,
        externalEuint8 encFlareDistrict,
        bytes calldata proof,
        bytes calldata caughtCleartexts,
        bytes calldata caughtProof
    ) external {
        Game storage g = _games[gameId];
        if (g.phase != Phase.RunnerTurn) revert WrongPhase();
        if (msg.sender != g.runner) revert NotYourTurn();
        if (g.hunterRevealPending && _applyHunterReveal(gameId, g, caughtCleartexts, caughtProof)) return;

        euint8 x = FHE.fromExternal(encX, proof);
        euint8 y = FHE.fromExternal(encY, proof);
        ebool flare = FHE.fromExternal(encFlare, proof);
        euint8 flareDistrict = FHE.and(FHE.fromExternal(encFlareDistrict, proof), 3);

        // 1. Move (an illegal destination means the Runner stays put).
        ebool legal = FHE.and(_isStreet(x, y), FHE.le(_dist(x, y, g.rx, g.ry), RUNNER_SPEED));
        g.rx = FHE.select(legal, x, g.rx);
        g.ry = FHE.select(legal, y, g.ry);

        // 2. Loot caches.
        ebool lootedNow = FHE.asEbool(false);
        for (uint256 i = 0; i < CACHES; i++) {
            ebool hit = FHE.and(_samePos(g.rx, g.ry, g.cx[i], g.cy[i]), FHE.not(g.looted[i]));
            g.looted[i] = FHE.or(g.looted[i], hit);
            g.found = FHE.add(g.found, FHE.asEuint8(hit));
            lootedNow = FHE.or(lootedNow, hit);
            FHE.allowThis(g.looted[i]);
        }
        _updateHint(g);

        // 3. Outcome: walking into an agent is a capture; reaching the exit with enough loot is an escape.
        ebool onAgent = FHE.or(_onPoint(g.rx, g.ry, g.ax[0], g.ay[0]), _onPoint(g.rx, g.ry, g.ax[1], g.ay[1]));
        ebool escaped = FHE.and(_samePos(g.rx, g.ry, g.exitX, g.exitY), FHE.ge(g.found, CACHES_TO_ESCAPE));
        euint8 status = FHE.select(
            onAgent,
            FHE.asEuint8(STATUS_CAUGHT),
            FHE.select(escaped, FHE.asEuint8(STATUS_ESCAPED), FHE.asEuint8(STATUS_RUNNING))
        );

        // 4. Alarm roll (onchain randomness): looting is noisy.
        euint8 roll = FHE.randEuint8();
        ebool alarm = FHE.lt(roll, FHE.select(lootedNow, FHE.asEuint8(ALARM_LOOT), FHE.asEuint8(ALARM_QUIET)));

        // 5. Flare: costs FLARE_COST OIL; only works if the payment went through.
        euint64 paid = _collect(g, msg.sender, FHE.select(flare, FHE.asEuint64(FLARE_COST), FHE.asEuint64(0)));
        ebool flareOn = FHE.and(flare, FHE.eq(paid, FLARE_COST));

        // 6. Public sighting: a flare overrides the real district, and the two are indistinguishable.
        euint8 realDistrict = FHE.or(FHE.shr(g.rx, 2), FHE.shl(FHE.shr(g.ry, 2), 1));
        ebool sighted = FHE.or(alarm, flareOn);
        euint8 district = FHE.select(
            sighted,
            FHE.select(flareOn, flareDistrict, realDistrict),
            FHE.asEuint8(0)
        );

        g.pendingSighted = FHE.makePubliclyDecryptable(sighted);
        g.pendingDistrict = FHE.makePubliclyDecryptable(district);
        g.pendingStatus = FHE.makePubliclyDecryptable(status);
        FHE.allowThis(g.pendingSighted);
        FHE.allowThis(g.pendingDistrict);
        FHE.allowThis(g.pendingStatus);
        g.runnerRevealPending = true;

        _pushTrail(gameId, g.rx, g.ry, flareOn, alarm);
        _shareRunnerState(g);

        g.phase = Phase.HunterTurn;
        g.deadline = uint64(block.timestamp) + TURN_TIMEOUT;
        emit RunnerMoved(
            gameId,
            g.round,
            FHE.toBytes32(g.pendingSighted),
            FHE.toBytes32(g.pendingDistrict),
            FHE.toBytes32(g.pendingStatus)
        );
    }

    // ================================================================ hunter

    /// @notice The Hunter's turn: move each agent up to one cell (public) and optionally scan around
    /// one agent for `SCAN_COST` OIL. The scan answer ("is the Runner within SCAN_RANGE?") is
    /// decryptable by the Hunter only.
    /// @param runnerCleartexts / runnerProof  KMS public decryption of (sighted, district, status)
    /// from the Runner's last turn. Pass empty bytes right after the Runner's placement.
    function hunterMove(
        uint256 gameId,
        uint8[2] calldata nx,
        uint8[2] calldata ny,
        uint8 scanAgent,
        bytes calldata runnerCleartexts,
        bytes calldata runnerProof
    ) external {
        Game storage g = _games[gameId];
        if (g.phase != Phase.HunterTurn) revert WrongPhase();
        if (msg.sender != g.hunter) revert NotYourTurn();
        if (g.runnerRevealPending && _applyRunnerReveal(gameId, g, runnerCleartexts, runnerProof)) return;
        if (scanAgent != NO_SCAN && scanAgent > 1) revert InvalidScanAgent();

        for (uint256 i = 0; i < 2; i++) {
            if (!_isStreetPlain(nx[i], ny[i]) || _distPlain(nx[i], ny[i], g.ax[i], g.ay[i]) > 1) {
                revert InvalidAgentMove();
            }
            g.ax[i] = nx[i];
            g.ay[i] = ny[i];
        }

        if (scanAgent != NO_SCAN) {
            euint64 paid = _collect(g, msg.sender, FHE.asEuint64(SCAN_COST));
            ebool inRange = FHE.and(
                FHE.le(_distToPoint(g.rx, g.ry, g.ax[scanAgent], g.ay[scanAgent]), SCAN_RANGE),
                FHE.eq(paid, SCAN_COST)
            );
            FHE.allowThis(inRange);
            FHE.allow(inRange, g.hunter);
            emit ScanResult(gameId, g.round, scanAgent, FHE.toBytes32(inRange));
        }

        ebool caught = FHE.or(_onPoint(g.rx, g.ry, g.ax[0], g.ay[0]), _onPoint(g.rx, g.ry, g.ax[1], g.ay[1]));
        g.pendingCaught = FHE.makePubliclyDecryptable(caught);
        FHE.allowThis(g.pendingCaught);
        emit HunterMoved(gameId, g.round, g.ax, g.ay, scanAgent, FHE.toBytes32(g.pendingCaught));

        if (g.round >= MAX_ROUNDS) {
            // The city is locked down: the Runner ran out of time.
            _finish(gameId, g.hunter, EndReason.OutOfTime);
            return;
        }

        g.hunterRevealPending = true;
        g.round += 1;
        g.phase = Phase.RunnerTurn;
        g.deadline = uint64(block.timestamp) + TURN_TIMEOUT;
    }

    // ================================================================ reveals & endings

    /// @notice Anyone can publish the KMS-verified result of the Runner's last turn (for example the
    /// Runner, to claim an escape right away).
    function revealRunnerTurn(uint256 gameId, bytes calldata cleartexts, bytes calldata decryptionProof) external {
        Game storage g = _games[gameId];
        if (g.phase != Phase.HunterTurn || !g.runnerRevealPending) revert NothingToReveal();
        _applyRunnerReveal(gameId, g, cleartexts, decryptionProof);
    }

    /// @notice Anyone can publish the KMS-verified "caught" flag of the Hunter's last turn.
    function revealHunterTurn(uint256 gameId, bytes calldata cleartexts, bytes calldata decryptionProof) external {
        Game storage g = _games[gameId];
        if (g.phase != Phase.RunnerTurn || !g.hunterRevealPending) revert NothingToReveal();
        _applyHunterReveal(gameId, g, cleartexts, decryptionProof);
    }

    /// @notice If the player to move lets the deadline pass, the other player wins.
    function claimTimeout(uint256 gameId) external {
        Game storage g = _games[gameId];
        if (block.timestamp <= g.deadline) revert DeadlineNotReached();
        if (g.phase == Phase.RunnerPlace || g.phase == Phase.RunnerTurn) {
            _finish(gameId, g.hunter, EndReason.Timeout);
        } else if (g.phase == Phase.HunterTurn) {
            _finish(gameId, g.runner, EndReason.Timeout);
        } else {
            revert WrongPhase();
        }
    }

    // ================================================================ views

    struct GameView {
        address runner;
        address hunter;
        address creator;
        Phase phase;
        uint8 round;
        uint64 deadline;
        uint8[2] ax;
        uint8[2] ay;
        bool runnerRevealPending;
        bool hunterRevealPending;
        bool lastSighted;
        uint8 lastDistrict;
        uint8 lastSightingRound;
        address winner;
        EndReason endReason;
    }

    function getGame(uint256 gameId) external view returns (GameView memory v) {
        Game storage g = _games[gameId];
        v = GameView({
            runner: g.runner,
            hunter: g.hunter,
            creator: g.creator,
            phase: g.phase,
            round: g.round,
            deadline: g.deadline,
            ax: g.ax,
            ay: g.ay,
            runnerRevealPending: g.runnerRevealPending,
            hunterRevealPending: g.hunterRevealPending,
            lastSighted: g.lastSighted,
            lastDistrict: g.lastDistrict,
            lastSightingRound: g.lastSightingRound,
            winner: g.winner,
            endReason: g.endReason
        });
    }

    /// @notice Encrypted handles the Runner can decrypt: position, caches found, hint, exit.
    function getRunnerHandles(
        uint256 gameId
    ) external view returns (bytes32 x, bytes32 y, bytes32 found, bytes32 hint, bytes32 exitX, bytes32 exitY) {
        Game storage g = _games[gameId];
        return (
            FHE.toBytes32(g.rx),
            FHE.toBytes32(g.ry),
            FHE.toBytes32(g.found),
            FHE.toBytes32(g.hint),
            FHE.toBytes32(g.exitX),
            FHE.toBytes32(g.exitY)
        );
    }

    /// @notice Handles waiting for public decryption: (sighted, district, status) after a Runner
    /// turn, (caught) after a Hunter turn.
    function getPendingHandles(
        uint256 gameId
    ) external view returns (bytes32 sighted, bytes32 district, bytes32 status, bytes32 caught) {
        Game storage g = _games[gameId];
        return (
            FHE.toBytes32(g.pendingSighted),
            FHE.toBytes32(g.pendingDistrict),
            FHE.toBytes32(g.pendingStatus),
            FHE.toBytes32(g.pendingCaught)
        );
    }

    /// @notice Everything that was hidden, in replay order. Publicly decryptable once the game is over.
    function getReplayHandles(
        uint256 gameId
    )
        external
        view
        returns (
            bytes32[] memory trailX,
            bytes32[] memory trailY,
            bytes32[] memory flares,
            bytes32[] memory alarms,
            bytes32[3] memory cacheX,
            bytes32[3] memory cacheY,
            bytes32 exitX,
            bytes32 exitY
        )
    {
        Game storage g = _games[gameId];
        uint256 n = _trailX[gameId].length;
        trailX = new bytes32[](n);
        trailY = new bytes32[](n);
        flares = new bytes32[](n);
        alarms = new bytes32[](n);
        for (uint256 i = 0; i < n; i++) {
            trailX[i] = FHE.toBytes32(_trailX[gameId][i]);
            trailY[i] = FHE.toBytes32(_trailY[gameId][i]);
            flares[i] = FHE.toBytes32(_trailFlare[gameId][i]);
            alarms[i] = FHE.toBytes32(_trailAlarm[gameId][i]);
        }
        for (uint256 i = 0; i < CACHES; i++) {
            cacheX[i] = FHE.toBytes32(g.cx[i]);
            cacheY[i] = FHE.toBytes32(g.cy[i]);
        }
        exitX = FHE.toBytes32(g.exitX);
        exitY = FHE.toBytes32(g.exitY);
    }

    /// @notice Check a replay's cleartexts against the KMS signatures without sending a transaction.
    function verifyReplay(
        bytes32[] calldata handles,
        bytes calldata cleartexts,
        bytes calldata decryptionProof
    ) external view returns (bool) {
        return FHE.isPublicDecryptionResultValid(handles, cleartexts, decryptionProof);
    }

    /// @notice Encrypted pot handle (readable by this contract only; the amount is not public).
    function potHandle(uint256 gameId) external view returns (bytes32) {
        return FHE.toBytes32(_games[gameId].pot);
    }

    // ================================================================ internals

    function _applyRunnerReveal(
        uint256 gameId,
        Game storage g,
        bytes calldata cleartexts,
        bytes calldata decryptionProof
    ) internal returns (bool ended) {
        bytes32[] memory handles = new bytes32[](3);
        handles[0] = FHE.toBytes32(g.pendingSighted);
        handles[1] = FHE.toBytes32(g.pendingDistrict);
        handles[2] = FHE.toBytes32(g.pendingStatus);
        FHE.checkSignatures(handles, cleartexts, decryptionProof);
        (bool sighted, uint8 district, uint8 status) = abi.decode(cleartexts, (bool, uint8, uint8));
        g.runnerRevealPending = false;
        g.lastSighted = sighted;
        if (sighted) {
            g.lastDistrict = district;
            g.lastSightingRound = g.round;
        }
        emit Sighting(gameId, g.round, sighted, district);

        if (status == STATUS_ESCAPED) {
            _finish(gameId, g.runner, EndReason.Escaped);
            return true;
        }
        if (status == STATUS_CAUGHT) {
            _finish(gameId, g.hunter, EndReason.Caught);
            return true;
        }
        return false;
    }

    function _applyHunterReveal(
        uint256 gameId,
        Game storage g,
        bytes calldata cleartexts,
        bytes calldata decryptionProof
    ) internal returns (bool ended) {
        bytes32[] memory handles = new bytes32[](1);
        handles[0] = FHE.toBytes32(g.pendingCaught);
        FHE.checkSignatures(handles, cleartexts, decryptionProof);
        bool caught = abi.decode(cleartexts, (bool));
        g.hunterRevealPending = false;
        if (caught) {
            _finish(gameId, g.hunter, EndReason.Caught);
            return true;
        }
        return false;
    }

    function _finish(uint256 gameId, address winner, EndReason reason) internal {
        Game storage g = _games[gameId];
        g.phase = Phase.Finished;
        g.winner = winner;
        g.endReason = reason;
        g.runnerRevealPending = false;
        g.hunterRevealPending = false;

        // Pay the whole encrypted pot to the winner.
        FHE.allowTransient(g.pot, address(token));
        token.confidentialTransfer(winner, g.pot);

        // Lift the fog: every hidden value becomes publicly decryptable for the replay.
        if (reason != EndReason.Cancelled && g.runner != address(0) && g.hunter != address(0)) {
            uint256 n = _trailX[gameId].length;
            for (uint256 i = 0; i < n; i++) {
                FHE.makePubliclyDecryptable(_trailX[gameId][i]);
                FHE.makePubliclyDecryptable(_trailY[gameId][i]);
                FHE.makePubliclyDecryptable(_trailFlare[gameId][i]);
                FHE.makePubliclyDecryptable(_trailAlarm[gameId][i]);
            }
            for (uint256 i = 0; i < CACHES; i++) {
                FHE.makePubliclyDecryptable(g.cx[i]);
                FHE.makePubliclyDecryptable(g.cy[i]);
            }
            FHE.makePubliclyDecryptable(g.exitX);
            FHE.makePubliclyDecryptable(g.exitY);
        }
        emit GameFinished(gameId, winner, reason);
    }

    /// @dev Pull `amount` OIL from `from` into the pot. Returns what was actually transferred
    /// (ERC-7984 transfers 0 instead of reverting when the balance is too low).
    function _collect(Game storage g, address from, euint64 amount) internal returns (euint64 paid) {
        FHE.allowTransient(amount, address(token));
        paid = token.confidentialTransferFrom(from, address(this), amount);
        g.pot = FHE.add(g.pot, paid);
        FHE.allowThis(g.pot);
    }

    function _pushTrail(uint256 gameId, euint8 x, euint8 y, ebool flare, ebool alarm) internal {
        FHE.allowThis(flare);
        FHE.allowThis(alarm);
        _trailX[gameId].push(x);
        _trailY[gameId].push(y);
        _trailFlare[gameId].push(flare);
        _trailAlarm[gameId].push(alarm);
    }

    function _shareRunnerState(Game storage g) internal {
        FHE.allowThis(g.rx);
        FHE.allowThis(g.ry);
        FHE.allowThis(g.found);
        FHE.allowThis(g.hint);
        FHE.allow(g.rx, g.runner);
        FHE.allow(g.ry, g.runner);
        FHE.allow(g.found, g.runner);
        FHE.allow(g.hint, g.runner);
    }

    /// @dev Hint = Chebyshev distance to the nearest cache that has not been looted (15 if none).
    function _updateHint(Game storage g) internal {
        euint8 best = FHE.asEuint8(15);
        for (uint256 i = 0; i < CACHES; i++) {
            euint8 d = FHE.select(g.looted[i], FHE.asEuint8(15), _dist(g.rx, g.ry, g.cx[i], g.cy[i]));
            best = FHE.min(best, d);
        }
        g.hint = best;
    }

    /// @dev Uniform x, y in [0, 8); a building cell (both odd) is shifted one row up onto a street,
    /// and a cell on police HQ (an agent start) is mirrored 4 columns away so it is never camped
    /// from turn one. Both fixes preserve parity, so the result is always a street.
    function _randomStreetCell() internal returns (euint8 x, euint8 y) {
        x = FHE.randEuint8(SIZE);
        y = FHE.randEuint8(SIZE);
        ebool building = FHE.eq(FHE.and(FHE.and(x, y), FHE.asEuint8(1)), FHE.asEuint8(1));
        y = FHE.select(building, FHE.sub(y, 1), y);
        ebool onHQ = FHE.or(_onPoint(x, y, 3, 4), _onPoint(x, y, 4, 3));
        x = FHE.select(onHQ, FHE.xor(x, 4), x);
    }

    /// @dev In bounds and not a building. Bounds: x | y < 8 iff both < 8.
    function _isStreet(euint8 x, euint8 y) internal returns (ebool) {
        ebool inBounds = FHE.lt(FHE.or(x, y), SIZE);
        ebool building = FHE.eq(FHE.and(FHE.and(x, y), FHE.asEuint8(1)), FHE.asEuint8(1));
        return FHE.and(inBounds, FHE.not(building));
    }

    function _dist(euint8 x1, euint8 y1, euint8 x2, euint8 y2) internal returns (euint8) {
        euint8 dx = FHE.sub(FHE.max(x1, x2), FHE.min(x1, x2));
        euint8 dy = FHE.sub(FHE.max(y1, y2), FHE.min(y1, y2));
        return FHE.max(dx, dy);
    }

    function _distToPoint(euint8 x, euint8 y, uint8 px, uint8 py) internal returns (euint8) {
        euint8 dx = FHE.sub(FHE.max(x, px), FHE.min(x, px));
        euint8 dy = FHE.sub(FHE.max(y, py), FHE.min(y, py));
        return FHE.max(dx, dy);
    }

    function _samePos(euint8 x1, euint8 y1, euint8 x2, euint8 y2) internal returns (ebool) {
        return FHE.and(FHE.eq(x1, x2), FHE.eq(y1, y2));
    }

    function _onPoint(euint8 x, euint8 y, uint8 px, uint8 py) internal returns (ebool) {
        return FHE.and(FHE.eq(x, px), FHE.eq(y, py));
    }

    function _isStreetPlain(uint8 x, uint8 y) internal pure returns (bool) {
        return x < SIZE && y < SIZE && !((x & y & 1) == 1);
    }

    function _distPlain(uint8 x1, uint8 y1, uint8 x2, uint8 y2) internal pure returns (uint8) {
        uint8 dx = x1 > x2 ? x1 - x2 : x2 - x1;
        uint8 dy = y1 > y2 ? y1 - y2 : y2 - y1;
        return dx > dy ? dx : dy;
    }
}
