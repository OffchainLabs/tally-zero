import Image from "next/image";

const LOGOS = {
  ethereum: { src: "/logos/EthereumLogoRoundLight.svg", name: "Ethereum" },
  arbitrum: { src: "/logos/ArbitrumOneLogo.svg", name: "Arbitrum One" },
} as const;

export type Chain = keyof typeof LOGOS;

/** The chain's name, as the rest of the L1 voting pages write it. */
export const chainName = (chain: Chain) => LOGOS[chain].name;

/**
 * A chain's logo, so a reader can tell the network at a glance. Decorative: the chain's name is
 * always written next to it.
 */
export function ChainLogo({
  chain,
  size = 16,
}: {
  chain: Chain;
  size?: number;
}) {
  return (
    <Image
      src={LOGOS[chain].src}
      alt=""
      width={size}
      height={size}
      data-chain-logo={chain}
      className="inline-block shrink-0"
    />
  );
}
