// Wallet connection through RainbowKit (wagmi + viem). The rest of the app talks to the chain with
// ethers: once a wallet is connected, its EIP-1193 provider is handed to `connectWallet`.
import { connectorsForWallets } from "@rainbow-me/rainbowkit";
import { injectedWallet, metaMaskWallet, rabbyWallet, rainbowWallet, walletConnectWallet } from "@rainbow-me/rainbowkit/wallets";
import { createConfig, http } from "wagmi";
import { sepolia } from "wagmi/chains";

const RPC = import.meta.env.VITE_SEPOLIA_RPC || "https://ethereum-sepolia-rpc.publicnode.com";
/** WalletConnect Cloud project id (free at cloud.reown.com). Browser-extension wallets work without one. */
const PROJECT_ID = import.meta.env.VITE_WALLETCONNECT_PROJECT_ID || "lantern-no-walletconnect";

const connectors = connectorsForWallets(
  [
    { groupName: "Popular", wallets: [metaMaskWallet, rabbyWallet, rainbowWallet] },
    { groupName: "More", wallets: [injectedWallet, ...(import.meta.env.VITE_WALLETCONNECT_PROJECT_ID ? [walletConnectWallet] : [])] },
  ],
  { appName: "Lantern", projectId: PROJECT_ID },
);

export const wagmiConfig = createConfig({
  connectors,
  chains: [sepolia],
  transports: { [sepolia.id]: http(RPC) },
});
