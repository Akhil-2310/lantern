import { DeployFunction } from "hardhat-deploy/types";
import { HardhatRuntimeEnvironment } from "hardhat/types";

/** Zama's confidential test USDC on Sepolia (ERC7984ERC20Wrapper over an open-mint USDCMock).
 * Source: https://github.com/zama-ai/protocol-apps/blob/main/docs/addresses/testnet/sepolia.md */
export const SEPOLIA_CUSDC = "0x7c5BF43B851c1dff1a4feE8dB225b87f2C223639";
export const SEPOLIA_USDC = "0x9b5Cd13b8eFbB58Dc25A05CF411D8056058aDFfF";

const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;

  let usdc = SEPOLIA_USDC;
  let cusdc = SEPOLIA_CUSDC;
  if (hre.network.name !== "sepolia") {
    // Local networks: stand-ins with the same interface as Zama's Sepolia tokens.
    usdc = (await deploy("MockUSDC", { from: deployer, log: true })).address;
    cusdc = (await deploy("MockConfidentialUSDC", { from: deployer, args: [usdc], log: true })).address;
  }

  const faucet = await deploy("LanternFaucet", { from: deployer, args: [usdc, cusdc], log: true });
  const lantern = await deploy("Lantern", { from: deployer, args: [cusdc], log: true });

  console.log(`cUSDC:         ${cusdc}`);
  console.log(`LanternFaucet: ${faucet.address}`);
  console.log(`Lantern:       ${lantern.address}`);
};
export default func;
func.id = "deploy_lantern_v2";
func.tags = ["Lantern"];
