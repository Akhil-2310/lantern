import { DeployFunction } from "hardhat-deploy/types";
import { HardhatRuntimeEnvironment } from "hardhat/types";

const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;

  const token = await deploy("LanternToken", { from: deployer, log: true });
  const lantern = await deploy("Lantern", { from: deployer, args: [token.address], log: true });

  console.log(`LanternToken (OIL): ${token.address}`);
  console.log(`Lantern:            ${lantern.address}`);
};
export default func;
func.id = "deploy_lantern";
func.tags = ["Lantern"];
