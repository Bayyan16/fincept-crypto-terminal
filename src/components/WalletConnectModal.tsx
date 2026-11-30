import React, { useEffect, useState } from 'react';
import { ShieldCheck, Copy, Check, RefreshCw, Wifi, KeyRound, Lock, X } from 'lucide-react';
import { ExecutionEnvironment, WalletConnectionState, WalletCredentials } from '../types/terminal';
import {
  pingExchangeVenueConnection,
  saveWalletsToVault,
  verifyRealAccountWithBackend,
} from '../engine/walletAdapter';
import {
  computeWalletRowIntegrityTag,
  deriveWalletRlsOwnerScope,
} from '../engine/rlsSecurityGuard';
import { computeBalanceTieredPositionPolicy } from '../../backend/realExecutionRouter.mjs';

interface WalletConnectModalProps {
  isOpen: boolean;
  onClose: () => void;
  wallets: WalletConnectionState[];
  onUpdateWallets: React.Dispatch<React.SetStateAction<WalletConnectionState[]>>;
  executionEnv?: ExecutionEnvironment;
}

const WALLET_MODAL_CSS = `
  @media (prefers-reduced-motion: no-preference) {
    @keyframes wmOverlayIn { from { opacity: 0; } to { opacity: 1; } }
    @keyframes wmOverlayOut { from { opacity: 1; } to { opacity: 0; } }
    @keyframes wmPanelIn {
      from { opacity: 0; transform: translateY(10px) scale(0.98); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    @keyframes wmPanelOut {
      from { opacity: 1; transform: translateY(0) scale(1); }
      to { opacity: 0; transform: translateY(8px) scale(0.98); }
    }
    .wm-overlay-in { animation: wmOverlayIn 160ms ease-out both; }
    .wm-overlay-out { animation: wmOverlayOut 160ms ease-in both; }
    .wm-panel-in { animation: wmPanelIn 180ms cubic-bezier(0.22, 1, 0.36, 1) both; }
    .wm-panel-out { animation: wmPanelOut 160ms ease-in both; }
  }
`;

export const WalletConnectModal: React.FC<WalletConnectModalProps> = ({
  isOpen,
  onClose,
  wallets,
  onUpdateWallets,
  executionEnv = 'PAPER_SANDBOX',
}) => {
  const [verifying, setVerifying] = useState(false);
  const [pinging, setPinging] = useState(false);
  const [publicIpv4, setPublicIpv4] = useState<string>('');
  const [copiedIp, setCopiedIp] = useState<boolean>(false);
  const [serverLatencyMs, setServerLatencyMs] = useState<number | null>(null);
  const [statusBanner, setStatusBanner] = useState<{
    tone: 'SUCCESS' | 'ERROR' | 'INFO';
    text: string;
  } | null>(null);
  const [visibility, setVisibility] = useState<'closed' | 'open' | 'closing'>('closed');

  const binanceWallet =
    wallets.find((w) => w.id === 'binance_api') || wallets[0];

  useEffect(() => {
    if (isOpen) {
      setVisibility('open');
      const useTestnet = Boolean(
        binanceWallet?.credentials?.useTestnet ?? executionEnv === 'EXCHANGE_TESTNET'
      );
      pingExchangeVenueConnection('binance_api', useTestnet)
        .then((r) => {
          if (r.publicIp) setPublicIpv4(r.publicIp);
          if (typeof r.latencyMs === 'number') setServerLatencyMs(r.latencyMs);
        })
        .catch(() => {});
      return;
    }
    setVisibility((prev) => (prev === 'open' ? 'closing' : 'closed'));
  }, [isOpen, executionEnv]);

  useEffect(() => {
    if (visibility !== 'closing') return;
    const t = window.setTimeout(() => setVisibility('closed'), 175);
    return () => window.clearTimeout(t);
  }, [visibility]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (visibility === 'closed' || !binanceWallet) return null;

  const isTestnet = Boolean(binanceWallet.credentials?.useTestnet);
  const tier = computeBalanceTieredPositionPolicy(
    binanceWallet.verifiedReal ? binanceWallet.balanceUsd : 0
  );

  const updateCredentialField = (
    field: keyof WalletCredentials,
    value: string | boolean
  ) => {
    onUpdateWallets((prev) => {
      const next = prev.map((w) =>
        w.id === 'binance_api'
          ? {
              ...w,
              credentials: {
                ...(w.credentials || {}),
                [field]: value,
              },
            }
          : w
      );
      saveWalletsToVault(next);
      return next;
    });
  };

  const handlePingServer = async () => {
    setPinging(true);
    setStatusBanner(null);
    const res = await pingExchangeVenueConnection('binance_api', isTestnet);
    if (res.publicIp) setPublicIpv4(res.publicIp);
    if (typeof res.latencyMs === 'number') setServerLatencyMs(res.latencyMs);
    setPinging(false);
    setStatusBanner({
      tone: res.ok ? 'SUCCESS' : 'ERROR',
      text: res.message,
    });
  };

  const handleCopyIp = async () => {
    if (!publicIpv4) return;
    try {
      await navigator.clipboard.writeText(publicIpv4);
      setCopiedIp(true);
      setTimeout(() => setCopiedIp(false), 2000);
    } catch {
      // ignore
    }
  };

  const handleVerifyBinance = async () => {
    setVerifying(true);
    setStatusBanner(null);
    const creds = binanceWallet.credentials || {};
    const res = await verifyRealAccountWithBackend('binance_api', creds);
    if (res.publicIp) setPublicIpv4(res.publicIp);
    setVerifying(false);

    if (!res.ok) {
      setStatusBanner({
        tone: 'ERROR',
        text: `Verifikasi Binance Gagal: ${res.error}`,
      });
      return;
    }

    const effectiveTestnet =
      typeof res.resolvedUseTestnet === 'boolean'
        ? res.resolvedUseTestnet
        : Boolean(creds.useTestnet);

    onUpdateWallets((prev) => {
      const next = prev.map((item) => {
        if (item.id !== 'binance_api') return item;
        const updatedRow: WalletConnectionState = {
          ...item,
          connected: true,
          verifiedReal: true,
          autoSignEnabled: true,
          chainBalances: res.chainBalances || item.chainBalances,
          futuresEnabled:
            typeof res.futuresEnabled === 'boolean' ? res.futuresEnabled : item.futuresEnabled,
          spotEnabled:
            typeof res.spotEnabled === 'boolean' ? res.spotEnabled : item.spotEnabled,
          futuresBalanceUsd:
            typeof res.futuresBalanceUsd === 'number'
              ? res.futuresBalanceUsd
              : item.futuresBalanceUsd,
          futuresEquityUsd:
            typeof res.futuresEquityUsd === 'number'
              ? res.futuresEquityUsd
              : item.futuresEquityUsd,
          spotBalanceUsd:
            typeof res.spotBalanceUsd === 'number' ? res.spotBalanceUsd : item.spotBalanceUsd,
          spotEquityUsd:
            typeof res.spotEquityUsd === 'number' ? res.spotEquityUsd : item.spotEquityUsd,
          addressOrKeyId: res.addressDisplay || item.addressOrKeyId,
          balanceUsd: res.balanceUsd ?? item.balanceUsd,
          rlsPolicyStatus: 'ENFORCED',
          credentials: {
            ...(item.credentials || {}),
            ...(res.resolvedSpotHost ? { binanceSpotHost: res.resolvedSpotHost } : {}),
            useTestnet: effectiveTestnet,
          },
        };
        return {
          ...updatedRow,
          rlsOwnerScope: deriveWalletRlsOwnerScope(updatedRow),
          rlsIntegrityTag: computeWalletRowIntegrityTag(updatedRow),
        };
      });
      saveWalletsToVault(next);
      return next;
    });

    setStatusBanner({
      tone: 'SUCCESS',
      text: `Binance ${effectiveTestnet ? 'Testnet/Demo' : 'Mainnet Real'} terverifikasi! Total Saldo Live: $${(
        res.balanceUsd ?? 0
      ).toLocaleString()} (${res.addressDisplay})`,
    });
  };

  const handleDisconnect = () => {
    onUpdateWallets((prev) => {
      const next = prev.map((item) =>
        item.id === 'binance_api'
          ? {
              ...item,
              connected: false,
              verifiedReal: false,
              autoSignEnabled: false,
              addressOrKeyId: 'Terputus — Masukkan API Key Binance',
            }
          : item
      );
      saveWalletsToVault(next);
      return next;
    });
    setStatusBanner({
      tone: 'INFO',
      text: 'Sesi koneksi Binance API telah diputus. Secret tidak pernah disimpan ke disk.',
    });
  };

  return (
    <>
      <style>{WALLET_MODAL_CSS}</style>
      <div
        data-testid="wallet-modal-overlay"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
        className={`fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-md p-4 ${
          visibility === 'closing' ? 'wm-overlay-out' : 'wm-overlay-in'
        }`}
      >
        <div
          data-testid="wallet-modal-panel"
          className={`w-full max-w-2xl bg-[#11161F] border border-white/10 rounded-2xl shadow-2xl flex flex-col max-h-[90vh] overflow-hidden ${
            visibility === 'closing' ? 'wm-panel-out' : 'wm-panel-in'
          }`}
        >
          {/* Minimalist Header */}
          <div className="flex items-center justify-between px-5 py-4 border-b border-white/[0.07] bg-[#0D1118]">
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-lg bg-[#F0B90B]/15 border border-[#F0B90B]/30 flex items-center justify-center text-[#F0B90B]">
                <KeyRound size={16} />
              </div>
              <div>
                <h2 className="text-sm font-semibold text-[#EAECEF] tracking-tight">
                  Binance Spot &amp; Futures API Vault
                </h2>
                <p className="text-[11px] text-[#848E9C]">
                  1 Dedicated Wallet • Sinkronisasi Data &amp; Eksekusi End-to-End 100% Binance
                </p>
              </div>
            </div>
            <button
              data-testid="wallet-modal-close"
              onClick={onClose}
              className="p-1.5 rounded-lg text-[#848E9C] hover:text-white hover:bg-white/[0.06] transition-colors"
              aria-label="Tutup modal Binance API"
            >
              <X size={16} />
            </button>
          </div>

          {/* RLS Security Strip */}
          <div
            data-testid="wallet-rls-security-banner"
            className="px-5 py-2.5 bg-[#0B0E14] border-b border-white/[0.06] flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#94A3B8]"
          >
            <div className="flex items-center gap-2">
              <ShieldCheck size={14} className="text-[#0ECB81] shrink-0" />
              <span>
                <strong className="text-[#EAECEF]">5-Layer RLS Shield</strong> • API Secret hanya hidup di RAM sesi &amp; izin wajib{' '}
                <strong className="text-[#EAECEF]">Trade-Only (Tanpa Withdraw)</strong>.
              </span>
            </div>
            <span
              data-testid="wallet-rls-enforced-badge"
              className="px-2 py-0.5 rounded-full bg-[#0ECB81]/12 text-[#0ECB81] border border-[#0ECB81]/30 text-[10px] font-medium"
            >
              RLS ENFORCED
            </span>
          </div>

          {/* Body */}
          <div className="p-5 overflow-y-auto space-y-4">
            {statusBanner && (
              <div
                className={`px-3.5 py-2.5 rounded-xl text-xs border ${
                  statusBanner.tone === 'SUCCESS'
                    ? 'bg-[#0ECB81]/10 border-[#0ECB81]/30 text-[#0ECB81]'
                    : statusBanner.tone === 'ERROR'
                      ? 'bg-[#F6465D]/10 border-[#F6465D]/30 text-[#F6465D]'
                      : 'bg-[#F0B90B]/10 border-[#F0B90B]/30 text-[#F0B90B]'
                }`}
              >
                {statusBanner.text}
              </div>
            )}

            {/* Live Account Summary Card */}
            <div className="p-4 rounded-xl bg-[#0D1118] border border-white/[0.07] space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span
                    className={`w-2 h-2 rounded-full ${
                      binanceWallet.verifiedReal
                        ? 'bg-[#0ECB81]'
                        : 'bg-[#F0B90B]'
                    }`}
                  />
                  <span className="text-xs font-semibold text-[#EAECEF]">
                    {binanceWallet.verifiedReal
                      ? isTestnet
                        ? 'Terverifikasi • Binance Testnet / Demo'
                        : 'Terverifikasi • Binance Real Mainnet'
                      : 'Mode Paper / Menunggu Verifikasi API'}
                  </span>
                </div>
                <div className="text-right font-mono">
                  <div className="text-lg font-semibold text-[#EAECEF] tabular-nums">
                    ${binanceWallet.balanceUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </div>
                  <div className="text-[10px] text-[#848E9C]">
                    {binanceWallet.verifiedReal
                      ? `Tier Otomasi: ${tier.tierLabel} (Maks ${tier.maxPositions} Posisi)`
                      : 'Estimasi Saldo Paper Sandbox'}
                  </div>
                </div>
              </div>

              {/* Sub-Account Breakdown (Futures & Spot) */}
              {binanceWallet.verifiedReal && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2 border-t border-white/[0.06]">
                  <div className="p-2.5 rounded-lg bg-[#11161F] border border-white/[0.06]">
                    <div className="text-[10px] uppercase tracking-wider text-[#848E9C]">
                      USDT-M Futures Margin
                    </div>
                    <div className="mt-1 flex items-baseline justify-between font-mono">
                      <span className="text-sm font-semibold text-[#EAECEF]">
                        ${(binanceWallet.futuresEquityUsd ?? binanceWallet.futuresBalanceUsd ?? 0).toFixed(2)}
                      </span>
                      <span className="text-[10px] text-[#0ECB81]">
                        Free: ${(binanceWallet.futuresBalanceUsd ?? 0).toFixed(2)}
                      </span>
                    </div>
                  </div>
                  <div className="p-2.5 rounded-lg bg-[#11161F] border border-white/[0.06]">
                    <div className="text-[10px] uppercase tracking-wider text-[#848E9C]">
                      Binance Spot Account
                    </div>
                    <div className="mt-1 flex items-baseline justify-between font-mono">
                      <span className="text-sm font-semibold text-[#EAECEF]">
                        ${(binanceWallet.spotEquityUsd ?? binanceWallet.spotBalanceUsd ?? 0).toFixed(2)}
                      </span>
                      <span className="text-[10px] text-[#F0B90B]">
                        Free USDT: ${(binanceWallet.spotBalanceUsd ?? 0).toFixed(2)}
                      </span>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Environment Toggle: Mainnet vs Testnet */}
            <div className="flex items-center justify-between p-3 rounded-xl bg-[#0D1118] border border-white/[0.07]">
              <div>
                <div className="text-xs font-medium text-[#EAECEF]">Target Jaringan API Binance</div>
                <div className="text-[11px] text-[#848E9C]">
                  {isTestnet
                    ? 'testnet.binancefuture.com & demo-api.binance.com (Dana Virtual)'
                    : 'fapi.binance.com & api.binance.com (Real Money)'}
                </div>
              </div>
              <div className="inline-flex rounded-lg bg-[#0B0E14] p-0.5 border border-white/[0.07]">
                <button
                  type="button"
                  onClick={() => updateCredentialField('useTestnet', false)}
                  className={`px-3 py-1 rounded-md text-[11px] font-medium transition-colors ${
                    !isTestnet
                      ? 'bg-[#F0B90B] text-[#0B0E14]'
                      : 'text-[#848E9C] hover:text-white'
                  }`}
                >
                  Real Mainnet
                </button>
                <button
                  type="button"
                  onClick={() => updateCredentialField('useTestnet', true)}
                  className={`px-3 py-1 rounded-md text-[11px] font-medium transition-colors ${
                    isTestnet
                      ? 'bg-[#38BDF8] text-[#0B0E14]'
                      : 'text-[#848E9C] hover:text-white'
                  }`}
                >
                  Testnet / Demo
                </button>
              </div>
            </div>

            {/* IP Whitelist Helper */}
            {publicIpv4 && (
              <div className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-xl bg-[#0D1118] border border-white/[0.07]">
                <div className="text-[11px] text-[#94A3B8]">
                  <span className="text-[#848E9C]">IP Publik Whitelist Binance:</span>{' '}
                  <code className="ml-1 px-1.5 py-0.5 rounded bg-white/[0.06] text-[#F0B90B] font-mono">
                    {publicIpv4}
                  </code>
                  {serverLatencyMs !== null && (
                    <span className="ml-2 text-[#0ECB81] font-mono">({serverLatencyMs} ms)</span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={handleCopyIp}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white/[0.05] hover:bg-white/[0.1] text-[11px] text-[#EAECEF] border border-white/[0.08]"
                >
                  {copiedIp ? <Check size={12} className="text-[#0ECB81]" /> : <Copy size={12} />}
                  {copiedIp ? 'Tersalin' : 'Salin IP'}
                </button>
              </div>
            )}

            {/* API Key & Secret Inputs */}
            <div className="space-y-3">
              <div>
                <label className="block text-[11px] font-medium text-[#94A3B8] mb-1">
                  Binance API Key (Spot &amp; USDT-M Futures)
                </label>
                <input
                  type="text"
                  value={binanceWallet.credentials?.apiKey || ''}
                  onChange={(e) => updateCredentialField('apiKey', e.target.value)}
                  placeholder="Tempel API Key Binance Anda..."
                  className="w-full px-3 py-2 rounded-lg bg-[#0B0E14] border border-white/10 focus:border-[#F0B90B] focus:outline-none text-xs font-mono text-[#EAECEF] placeholder-[#5E6673]"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-[#94A3B8] mb-1 flex items-center justify-between">
                  <span>Binance API Secret (HMAC-SHA256)</span>
                  <span className="inline-flex items-center gap-1 text-[10px] text-[#0ECB81]">
                    <Lock size={10} /> RAM-Only Ephemeral Session
                  </span>
                </label>
                <input
                  type="password"
                  value={binanceWallet.credentials?.apiSecret || ''}
                  onChange={(e) => updateCredentialField('apiSecret', e.target.value)}
                  placeholder="Tempel API Secret Binance Anda..."
                  className="w-full px-3 py-2 rounded-lg bg-[#0B0E14] border border-white/10 focus:border-[#F0B90B] focus:outline-none text-xs font-mono text-[#EAECEF] placeholder-[#5E6673]"
                />
              </div>
            </div>

            {/* Action Buttons */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handlePingServer}
                  disabled={pinging}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 text-xs font-medium text-[#EAECEF]"
                >
                  <Wifi size={13} className="text-[#F0B90B]" />
                  {pinging ? 'Menguji...' : 'Tes Koneksi Binance'}
                </button>
                {binanceWallet.verifiedReal && (
                  <button
                    type="button"
                    onClick={handleDisconnect}
                    className="px-3 py-2 rounded-lg bg-[#F6465D]/10 hover:bg-[#F6465D]/20 border border-[#F6465D]/30 text-xs font-medium text-[#F6465D]"
                  >
                    Putus Koneksi
                  </button>
                )}
              </div>

              <button
                type="button"
                onClick={handleVerifyBinance}
                disabled={verifying}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#F0B90B] hover:bg-[#FCD535] text-[#0B0E14] text-xs font-semibold transition-colors"
              >
                <RefreshCw size={13} className={verifying ? 'animate-spin' : ''} />
                {verifying ? 'Memverifikasi...' : 'Verifikasi & Sinkron Saldo Real'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
};
