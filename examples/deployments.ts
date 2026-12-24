export type DeploymentFile = {
  chainId: number;
  commit?: string;
  compiler?: { solc: string; viaIR: boolean; optimizer: boolean; optimizerRuns: number; evmVersion: string };
  deployer?: string;
  fromBlock: number | string;
  deployedAt?: string;
  token: {
    address: string;
    name: string;
    version: string;
    symbol: string;
    decimals: number;
    domainSeparator?: string;
    tx?: string;
    block?: number;
  };
  escrow: string;
  erc3009Collector: string;
  permit2Collector?: string;
  permit2?: string;
  multicall: string;
  rules: string;
  bonds?: string;
  beacon: string;
  expiryMarginSec?: number;
  beaconMarginSec?: number;
  appliesCure?: boolean;
  appliesCancel?: boolean;
  checks?: Record<string, string | boolean>;
  contracts?: Record<string, { address: string; tx: string; block: number; args: string[]; [extra: string]: unknown }>;
  existing?: Record<string, { address: string; codeHash: string; deployedBy: string; version: string; tokenStoreImplementation?: string }>;
};

/**
 * Ethereum Sepolia (chain id 11155111): the deployment in contracts/deployments/sepolia.json, from the contracts at
 * 1adfa55. Written by scripts/record-copies.mjs; earlier deployments are the dated records beside it.
 */
export const SEPOLIA: DeploymentFile | null = {
  chainId: 11155111,
  commit: '1adfa55b7b6dabe94325b7731cbd3760f518e01d',
  compiler: {
    solc: '0.8.28',
    viaIR: true,
    optimizer: true,
    optimizerRuns: 200,
    evmVersion: 'prague',
  },
  deployer: '0xa27Cd8A0cF6D15559aF9E6Ff9ebd885da57C3E6a',
  fromBlock: 12169902,
  deployedAt: '2026-11-19T17:38:24Z',
  escrow: '0x7FaE06D96c739F6DA6F40610b34998d8cf83D5d9',
  erc3009Collector: '0x54169Df23Be4B7De17dc6b7B47B9B09394443D8A',
  multicall: '0xcA11bde05977b3631167028862bE2a173976CA11',
  rules: '0xaAF8A86e54B1Cb867c00BD452c78981664153d56',
  beacon: '0xae2742A788C4c4689A75fCd25d54d12641A14a57',
  expiryMarginSec: 86400,
  beaconMarginSec: 29,
  token: {
    address: '0xf1A4B68b201e9Eddef8a054FB6a931b849d18504',
    name: 'Crow Test USDC',
    version: '1',
    symbol: 'tUSDC',
    decimals: 6,
    domainSeparator: '0xef8734bde089295dcdbe6e979fc78890c76fd15dab881b81de112e4c3e9e245c',
    tx: '0x56b6510de2a455d1a300c7be3d13bf779ec81a27cdb1929d5fe1e1c7b78012b4',
    block: 12169906,
  },
  checks: {
    creationCodeMatchesBuild: true,
    multicallCodeHash: '0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891',
    beaconCodeHash: '0xde884f9769db41d18b0b604a7f722bab6134fa6652f727badcd58360dff83924',
    beaconRound1000Value: '0xfe290beca10872ef2fb164d2aa4442de4566183ec51c56ff3cd603d930e54fdd',
    beaconRefusesOutsideG1: true,
    beaconRefusesAnotherRound: true,
  },
  contracts: {
    AuthCaptureEscrow: {
      address: '0x7FaE06D96c739F6DA6F40610b34998d8cf83D5d9',
      tx: '0x9a2d7c626ad686bdfb5f261aca70648be3dae4135a6937ea023572ddf693960b',
      block: 12169902,
      args: [],
      tokenStoreImplementation: '0xD6F3C4Be99Bbf5064FBBC4853A4B7F5b15156BDA',
    },
    ERC3009PaymentCollector: {
      address: '0x54169Df23Be4B7De17dc6b7B47B9B09394443D8A',
      tx: '0xc21173f48dbef2370a44d9884e0a51d537e63819b24aa2e4c9e3896b70bd0dc5',
      block: 12169903,
      args: [
        '0x7FaE06D96c739F6DA6F40610b34998d8cf83D5d9',
        '0xcA11bde05977b3631167028862bE2a173976CA11',
      ],
    },
    DrandQuicknetBeacon: {
      address: '0xae2742A788C4c4689A75fCd25d54d12641A14a57',
      tx: '0x081810af7d0cbea36665fb5de61a7194b9eeabd544f7cfb9f9d61c39e59d0e63',
      block: 12169905,
      args: [
        '250000',
      ],
    },
    HoldbackRules: {
      address: '0xaAF8A86e54B1Cb867c00BD452c78981664153d56',
      tx: '0xbc750e5c579e01cb5fdb8bfd1a4bbf7dffcf8657b421afde775bddf1bc163302',
      block: 12169907,
      args: [
        '0x7FaE06D96c739F6DA6F40610b34998d8cf83D5d9',
        '0x54169Df23Be4B7De17dc6b7B47B9B09394443D8A',
        '86400',
        '0xae2742A788C4c4689A75fCd25d54d12641A14a57',
        '0xf1A4B68b201e9Eddef8a054FB6a931b849d18504',
        '29',
      ],
    },
  },
};
