/**
 * Connection Form Component
 *
 * Form for creating and editing SSH/SFTP connections
 */

import { useState, useEffect, useRef } from 'react';
import { useTranslation } from '../i18n/i18n';
import {
  type CreateConnectionInput,
  type UpdateConnectionInput,
  type ConnectionInfo,
  type Protocol,
  type RevealedSecret,
} from '../store/connectionsStore';
import type { QuickSSHConnectionInfo } from './QuickSSHModal';
import { AuthSection } from './AuthSection';
import { useServerSession } from '../store/serverSessionStore';
import { LabelField, type LabelOffer } from './Labels';
import { SUGGESTED_SWATCHES } from '../theme/swatches';
import { SwatchGrid } from './SwatchGrid';
import {
  makeAuthState,
  storedAuthType,
  toAuthMethodInput,
  type AuthState,
} from '../utils/authMethod';

interface ConnectionFormProps {
  /** Read a stored secret back into the fields (ADR 0024 §5). Absent ⇒ not offered. */
  reveal?: (conn: ConnectionInfo) => Promise<RevealedSecret>;
  connection?: ConnectionInfo | null;
  prefillData?: QuickSSHConnectionInfo | null;
  onClose: () => void;
  onSuccess?: () => void;
  // The active context's connection source (ADR 0014): local = the store; accounts
  // = browser-crypto over the per-user vault. The form is context-agnostic.
  create: (input: CreateConnectionInput) => Promise<void>;
  update: (input: UpdateConnectionInput) => Promise<void>;
  // Other saved connections, offered as a jump host (ProxyJump) for this one.
  jumpCandidates?: ConnectionInfo[];
  // ADR 0016: shared collections the caller may save into (owner/editor). When
  // present (accounts context), the form offers a "save to collection" target.
  collectionTargets?: { id: string; name: string }[];
  /**
   * Open the vocabulary of the collection this machine is being saved into.
   *
   * The field offers declared words and declares none, so this is the answer to "where
   * do I add one". A DIALOG OVER THIS ONE rather than a page: everything typed here is
   * still here when it closes, which is the same reason this form refuses to close on a
   * stray backdrop click.
   */
  onDeclareLabels?: (collectionId: string) => void;
  /** True while the caller has a dialog open above this form: Escape belongs to that one. */
  escapeDisabled?: boolean;
  // Preselect this collection as the save target (e.g. opening the form from a
  // collection view). Only applies when creating.
  defaultCollectionId?: string | null;
  // Preselect this sub-folder path (e.g. opening the form from a folder's ＋).
  defaultFolder?: string | null;
  /**
   * Every label on offer, with its scope (`components/Labels.tsx`).
   *
   * Passed in rather than read here, because what is on offer depends on which collection
   * is being saved into and on the instance's own list — neither of which is this form's
   * to know. Absent ⇒ the field still works and offers nothing, which is the state of a
   * vault where nobody has labelled anything yet.
   */
  labelOffers?: LabelOffer[];
}

export function ConnectionForm({
  connection,
  prefillData,
  onClose,
  onSuccess,
  create,
  update,
  reveal,
  jumpCandidates,
  collectionTargets,
  onDeclareLabels,
  escapeDisabled,
  defaultCollectionId,
  defaultFolder,
  labelOffers,
}: ConnectionFormProps) {
  const { t } = useTranslation();

  // Form state - use prefillData if provided, otherwise use connection data
  const [name, setName] = useState(
    connection?.name || (prefillData ? `${prefillData.username}@${prefillData.host}` : ''),
  );
  const [protocol, setProtocol] = useState<Protocol>((connection?.protocol as Protocol) || 'SSH');
  const [hostname, setHostname] = useState(connection?.hostname || prefillData?.host || '');
  const [port, setPort] = useState(connection?.port || prefillData?.port || 22);
  const [username, setUsername] = useState(connection?.username || prefillData?.username || '');
  // Authentication state — shared shape with Quick SSH via <AuthSection>.
  // Seeded from the connection being edited, not only from a prefill (ADR 0024 §6). It
  // used to take the prefill alone, so every saved machine reopened as "Password" with
  // empty fields: you could not see which key it used, and typing a password in what
  // looked like the password field converted a key-based machine to password auth without
  // a word. Secrets stay absent — "leave empty to keep" — and a path is not a secret.
  // A plain flag, read from the prop's presence alone: whether this form creates a machine.
  const isNewMachine = connection === undefined || connection === null;
  const [auth, setAuth] = useState<AuthState>(
    makeAuthState({
      authType: (prefillData?.authType ?? storedAuthType(connection)) as AuthState['authType'],
      password: prefillData?.password ?? '',
      keyPath: prefillData?.keyPath ?? connection?.keyPath ?? '',
      // The support the record already uses, so editing a machine does not convert it
      // (ADR 0028 §1). A record with a path keeps its path; anything else is carried,
      // which is the default for a machine being created.
      keySupport: connection?.authType === 'publicKey' ? 'path' : 'carried',
      passphrase: prefillData?.passphrase ?? '',
      // Ticked when one is in fact stored, so the box states the machine's condition
      // rather than a default: it rendered unticked on a machine whose passphrase Rite
      // was holding, which reads as "nothing is kept" and is the opposite of the truth.
      rememberPassphrase: connection?.hasStoredPassphrase === true,
      // An edited machine states its condition, for the same reason. A new one starts
      // ticked: a password forgotten in an unticked box meant saving the machine again,
      // and Rite kept passwords by default before ADR 0024 §4 reached them. Where the
      // instance forbids it, `mayRemember` below wins at save time.
      rememberPassword: isNewMachine || connection?.hasStoredPassword === true,
    }),
  );
  const mayRemember = useServerSession((st) => st.mode)?.allowSecretStorage !== false;
  const [folder, setFolder] = useState(connection?.folder || defaultFolder || '');
  // ADR 0016 save target (accounts context): a collection id. "Personal" (the
  // vault-backed collection) is always the first target, the default.
  const [collectionTargetId, setCollectionTargetId] = useState<string>(
    connection?.collectionId ?? defaultCollectionId ?? collectionTargets?.[0]?.id ?? '',
  );
  const [color, setColor] = useState(connection?.color || '');
  // Carried through unchanged: a machine keeps the icon it has, and there is no picker to
  // choose one with yet ("Custom tab icons and colors", docs/ROADMAP.md). The backlog lives
  // in the roadmap, which gets read, rather than in a marker on a line of source.
  const icon = connection?.icon || '';
  // Health-check opt-out (ADR 0017): false ⇒ never actively probe this machine.
  const [hcOptOut, setHcOptOut] = useState(connection?.hc === false);
  const [notes, setNotes] = useState(connection?.notes || '');
  const [labels, setLabels] = useState(connection?.labels ?? []);
  const [preconnect, setPreconnect] = useState(connection?.preconnect || '');
  const [jump, setJump] = useState(connection?.jump || '');
  const [sshKeepAliveOverride, setSshKeepAliveOverride] = useState<string | null>(
    connection?.sshKeepAliveOverride ?? null,
  );
  const [sshKeepAliveInterval, setSshKeepAliveInterval] = useState<number | null>(
    connection?.sshKeepAliveInterval ?? null,
  );

  // Dropdown state for keep-alive
  const [selectedKeepAlive, setSelectedKeepAlive] = useState<number | 'disabled'>('disabled');
  const [customKeepAlive, setCustomKeepAlive] = useState<string>('');
  const [showKeepAliveDropdown, setShowKeepAliveDropdown] = useState(false);
  const keepAliveDropdownRef = useRef<HTMLDivElement>(null);

  // UI state
  const [showProtocolDropdown, setShowProtocolDropdown] = useState(false);
  const protocolDropdownRef = useRef<HTMLDivElement>(null);

  // Esc is the keyboard way out, now that a click outside is not one (see the backdrop).
  //
  // AND IT STANDS DOWN WHILE SOMETHING IS OPEN ABOVE IT. The listener is on `document`, so
  // it fires for a key pressed anywhere — including inside the vocabulary dialog this form
  // opens through `onDeclareLabels`, which is rendered by the WORKSPACE and layered over
  // it. Escape there read as "close the machine form": the dialog stayed (its state is not
  // here) and a half-filled form was unmounted with everything typed into it. That is the
  // exact loss the declare link exists to prevent, so the owner of the top layer says when
  // this one may listen.
  useEffect(() => {
    if (escapeDisabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, escapeDisabled]);

  const [errors, setErrors] = useState<Record<string, string>>({});
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Initialize keep-alive dropdown based on connection settings
  useEffect(() => {
    // Sync the keep-alive dropdown from the connection being edited; these
    // setState calls intentionally run only when the connection changes.
    /* eslint-disable react-hooks/set-state-in-effect */
    if (connection) {
      if (sshKeepAliveOverride === null || sshKeepAliveOverride === 'disabled') {
        // No override or disabled
        setSelectedKeepAlive('disabled');
      } else if (sshKeepAliveOverride === 'enabled') {
        if (sshKeepAliveInterval && [15, 30, 60].includes(sshKeepAliveInterval)) {
          setSelectedKeepAlive(sshKeepAliveInterval);
        } else if (sshKeepAliveInterval && sshKeepAliveInterval > 0) {
          setSelectedKeepAlive(-1);
          setCustomKeepAlive(String(sshKeepAliveInterval));
        } else {
          setSelectedKeepAlive(30); // Default
        }
      }
    }
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [connection, sshKeepAliveOverride, sshKeepAliveInterval]);

  // Close dropdowns when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (
        protocolDropdownRef.current &&
        !protocolDropdownRef.current.contains(event.target as Node)
      ) {
        setShowProtocolDropdown(false);
      }
      if (
        keepAliveDropdownRef.current &&
        !keepAliveDropdownRef.current.contains(event.target as Node)
      ) {
        setShowKeepAliveDropdown(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Validation
  const validate = (): boolean => {
    const newErrors: Record<string, string> = {};

    if (!name.trim()) {
      newErrors.name = t('connections.validation.nameRequired');
    }

    if (!hostname.trim()) {
      newErrors.hostname = t('connections.validation.hostnameRequired');
    }

    if (port < 1 || port > 65535) {
      newErrors.port = t('connections.validation.portInvalid');
    }

    if (!username.trim()) {
      newErrors.username = t('connections.validation.usernameRequired');
    }

    if (auth.authType === 'password' && !auth.password && !connection) {
      newErrors.password = t('connections.validation.passwordRequired');
    }

    // Each support needs its own thing, and an edit that already holds one needs neither:
    // the update keeps what it does not mention (ADR 0028 §6).
    const hasStoredKey =
      !!connection && (connection.authType === 'publicKey' || connection.authType === 'vaultKey');
    // Switching support is a change in its own right: picking "a file on this computer" and
    // typing nothing must not quietly leave the machine carrying its key.
    const switchedSupport =
      !!connection &&
      (connection.authType === 'publicKey' ? 'path' : 'carried') !== auth.keySupport;
    if (auth.authType === 'publicKey' && (!hasStoredKey || switchedSupport)) {
      if (auth.keySupport === 'path' && !auth.keyPath.trim()) {
        newErrors.keyPath = t('connections.validation.keyPathRequired');
      }
      if (auth.keySupport === 'carried' && !auth.key) {
        newErrors.keyPath = t('connections.validation.keyFileRequired');
      }
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  // Keep-alive dropdown helpers
  const getKeepAliveLabel = () => {
    if (selectedKeepAlive === 'disabled') return t('sshKeepAlive.disabled');
    if (selectedKeepAlive === 15) return `15 ${t('sshKeepAlive.seconds')}`;
    if (selectedKeepAlive === 30) return `30 ${t('sshKeepAlive.seconds')}`;
    if (selectedKeepAlive === 60) return `60 ${t('sshKeepAlive.seconds')}`;
    if (selectedKeepAlive === -1) {
      return customKeepAlive
        ? `${customKeepAlive} ${t('sshKeepAlive.seconds')}`
        : t('sshKeepAlive.custom');
    }
    return t('sshKeepAlive.disabled');
  };

  const handleKeepAliveChange = (value: number | 'disabled') => {
    setSelectedKeepAlive(value);
    setShowKeepAliveDropdown(false);

    // Map to backend values
    if (value === 'disabled') {
      setSshKeepAliveOverride('disabled');
      setSshKeepAliveInterval(null);
      setCustomKeepAlive('');
    } else if (value === -1) {
      setSshKeepAliveOverride('enabled');
      // Custom value will be set when user types
    } else {
      setSshKeepAliveOverride('enabled');
      setSshKeepAliveInterval(value);
      setCustomKeepAlive('');
    }
  };

  // Handle submit
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!validate()) {
      return;
    }

    setIsSubmitting(true);
    // The instance's policy binds this form (ADR 0024 §4): where no secret may rest, the
    // ticked default of a new machine — a box the member never saw — keeps nothing. An
    // edited machine carries what its record already holds, as before.
    const kept =
      mayRemember || connection
        ? auth
        : { ...auth, rememberPassword: false, rememberPassphrase: false };

    try {
      if (connection) {
        // Update existing connection
        const input: UpdateConnectionInput = {
          id: connection.id,
          name,
          protocol,
          hostname,
          port,
          username,
          ...(folder && { folder }),
          color: color || null, // always send so "no colour" takes a chosen one off
          ...(icon && { icon }),
          ...(notes && { notes }),
          // Always sent, because a list replaces rather than merges — so an edit that
          // takes the last label off has to say so.
          labels,
          sshKeepAliveOverride: sshKeepAliveOverride,
          sshKeepAliveInterval: sshKeepAliveInterval,
          preconnect: preconnect.trim() || null, // always send so clearing it works
          jump: jump || null, // always send so clearing it works
          hc: hcOptOut ? false : null, // always send so turning it back off clears the opt-out
        };

        // Only include auth method when there's something to change: for password
        // keep the existing one if left blank; key-file needs a path; agent has no
        // secret so it's always safe to (re)apply.
        if (kept.authType === 'password') {
          // A typed password goes in only if it is to be kept; either way the record says
          // whether to ask next time, and unticking the box on a machine that stores one
          // has to remove it — the same three moves the key branch below makes.
          if (kept.password && kept.rememberPassword) {
            input.authMethod = { type: 'password', password: kept.password };
          }
          input.needsPassword = !kept.rememberPassword;
          if (connection?.hasStoredPassword && !kept.rememberPassword) {
            input.forgetPassword = true;
          }
        } else if (kept.authType === 'publicKey') {
          // Nothing new given ⇒ no `authMethod` in the update, so the core keeps the
          // stored one. This is what lets you rename a key-based machine.
          // Nothing given for this support ⇒ no `authMethod` in the update, so the core
          // keeps the stored one. This is what lets you rename a key-based machine.
          // Validation above already insists on it when the support changed.
          const given = kept.keySupport === 'path' ? !!kept.keyPath.trim() : !!kept.key;
          if (given) input.authMethod = toAuthMethodInput(kept, 'store');
          // A passphrase typed and not kept: the record says to ask next time, so a key
          // with no passphrase at all is never prompted for.
          input.needsPassphrase = !!kept.passphrase && !kept.rememberPassphrase;
          // Unticking the box on a machine that stores one has to remove it. The client
          // does not hold the key, so it cannot send an `authMethod` without the
          // passphrase — it says what it wants instead, and the core does it.
          if (connection?.hasStoredPassphrase && !kept.rememberPassphrase && !kept.passphrase) {
            input.forgetPassphrase = true;
          }
        } else {
          input.authMethod = toAuthMethodInput(kept, 'store');
        }

        await update(input);
      } else {
        // Create new connection
        const input: CreateConnectionInput = {
          name,
          protocol,
          hostname,
          port,
          username,
          authMethod: toAuthMethodInput(kept, 'store'),
          // See the update path: a passphrase typed and not kept means ask next time.
          needsPassphrase:
            kept.authType === 'publicKey' && !!kept.passphrase && !kept.rememberPassphrase,
          // A password machine that keeps none is asked at connect time (ADR 0024 §4).
          needsPassword: kept.authType === 'password' && !kept.rememberPassword,
          ...(folder && { folder }),
          ...(collectionTargetId && { collectionId: collectionTargetId }),
          ...(color && { color }),
          ...(icon && { icon }),
          ...(notes && { notes }),
          ...(labels.length !== 0 && { labels }),
          sshKeepAliveOverride: sshKeepAliveOverride,
          sshKeepAliveInterval: sshKeepAliveInterval,
          ...(preconnect.trim() && { preconnect: preconnect.trim() }),
          ...(jump && { jump }),
          ...(hcOptOut && { hc: false }),
        };

        await create(input);
      }

      onSuccess?.();
      onClose();
    } catch (error) {
      console.error('Failed to save connection:', error);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    // No `onClick={onClose}` on the backdrop: this form holds typed work, and a stray
    // click outside it threw all of it away. Worse, it did so for clicks nobody aimed at
    // the backdrop — a native `<select>` (the jump host, the protocol, keep-alive) opens an
    // OS-level popup in the desktop shell, and the click that dismisses the popup lands on
    // the page. So choosing a jump host closed the whole dialog. Esc and Cancel are the
    // ways out, both deliberate.
    <div className="m-backdrop">
      <div className="m-modal max-w-2xl max-h-[90vh] overflow-y-auto p-6">
        {/* Header */}
        <div className="mb-5 flex items-start justify-between">
          <div>
            <h2 className="text-xl font-semibold">
              {connection ? t('connections.titleEdit') : t('connections.titleNew')}
            </h2>
            {defaultCollectionId &&
              collectionTargets?.find(
                (c) => c.id === (connection?.collectionId ?? defaultCollectionId),
              ) && (
                <p className="mt-1 text-sm text-muted-foreground">
                  {t('connections.inCollection', {
                    name:
                      collectionTargets.find(
                        (c) => c.id === (connection?.collectionId ?? defaultCollectionId),
                      )?.name ?? '',
                  })}
                </p>
              )}
          </div>
          <button
            onClick={onClose}
            className="text-muted-foreground hover:text-foreground"
            aria-label={t('connections.cancel')}
          >
            <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M6 18L18 6M6 6l12 12"
              />
            </svg>
          </button>
        </div>

        {/* Form */}
        <form onSubmit={handleSubmit} className="space-y-4">
          {/* Name */}
          <div>
            <label className="mb-1 block text-sm font-medium">
              {t('connections.name')} <span className="text-red-500">*</span>
            </label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('connections.namePlaceholder')}
              className="w-full rounded border border-border bg-input px-3 py-2 text-foreground focus:border-primary focus:outline-none"
            />
            {errors.name && <p className="mt-1 text-sm text-red-500">{errors.name}</p>}
          </div>

          {/* Protocol Dropdown */}
          <div ref={protocolDropdownRef}>
            <label className="mb-1 block text-sm font-medium">{t('connections.protocol')}</label>
            <div className="relative">
              <button
                type="button"
                onClick={() => setShowProtocolDropdown(!showProtocolDropdown)}
                className="w-full rounded border border-border bg-input px-3 py-2 text-left text-foreground focus:border-primary focus:outline-none flex justify-between items-center"
              >
                <span>{protocol}</span>
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M19 9l-7 7-7-7"
                  />
                </svg>
              </button>

              {/* Dropdown Menu */}
              {showProtocolDropdown && (
                <div className="absolute z-10 mt-1 w-full rounded border border-border bg-background shadow-lg divide-y divide-border">
                  <button
                    type="button"
                    onClick={() => {
                      setProtocol('SSH');
                      setShowProtocolDropdown(false);
                      // Update port to default SSH port if it's SFTP port
                      if (port === 22 || port === 2222) setPort(22);
                    }}
                    className="w-full px-3 py-2 text-left hover:bg-muted transition-colors"
                  >
                    SSH
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setProtocol('SFTP');
                      setShowProtocolDropdown(false);
                      // Keep port as is, SFTP typically uses same port as SSH
                    }}
                    className="w-full px-3 py-2 text-left hover:bg-muted transition-colors"
                  >
                    SFTP
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Hostname and Port */}
          <div className="grid grid-cols-3 gap-4">
            <div className="col-span-2">
              <label className="mb-1 block text-sm font-medium">
                {t('connections.hostname')} <span className="text-red-500">*</span>
              </label>
              <input
                type="text"
                value={hostname}
                onChange={(e) => setHostname(e.target.value)}
                placeholder={t('connections.hostnamePlaceholder')}
                className="w-full rounded border border-border bg-input px-3 py-2 text-foreground focus:border-primary focus:outline-none"
              />
              {errors.hostname && <p className="mt-1 text-sm text-red-500">{errors.hostname}</p>}
            </div>
            <div>
              <label className="mb-1 block text-sm font-medium">
                {t('connections.port')} <span className="text-red-500">*</span>
              </label>
              <input
                type="number"
                value={port}
                onChange={(e) => setPort(parseInt(e.target.value) || 22)}
                className="w-full rounded border border-border bg-input px-3 py-2 text-foreground focus:border-primary focus:outline-none"
              />
              {errors.port && <p className="mt-1 text-sm text-red-500">{errors.port}</p>}
            </div>
          </div>

          {/* Username */}
          <div>
            <label className="mb-1 block text-sm font-medium">
              {t('connections.username')} <span className="text-red-500">*</span>
            </label>
            <input
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder={t('connections.usernamePlaceholder')}
              className="w-full rounded border border-border bg-input px-3 py-2 text-foreground focus:border-primary focus:outline-none"
            />
            {errors.username && <p className="mt-1 text-sm text-red-500">{errors.username}</p>}
          </div>

          {/* LABELS, HERE AND NOT UNDER "ADVANCED OPTIONS", which is where they were.
              A label is how a machine is FOUND again — the same job as its name and its
              host, which are the two fields above. It is also searchable: the library's
              search reads it and the collection has a `Label ▾` filter on it, so a field
              that feeds the search sat behind a fold called "advanced", under Folder and
              Notes. The cost showed up as a question — "how do I add a label?" — and then
              again when the first test for this field timed out with the form open and no
              labels anywhere on it.

              Folder and Notes stay advanced: one is a personal arrangement, the other is
              prose, and neither is searched. */}
          <div>
            <LabelField
              labels={labels}
              onChange={setLabels}
              vocabulary={labelOffers ?? []}
              inputId="machine-labels-input"
              testPrefix="machine-labels"
              // GATED ON THE NAME, not on the id: a preselected collection that is not in
              // `collectionTargets` — read-only, or not fetched yet — used to render
              // "Declare a word for …" with a blank where the name goes, and still open it.
              declare={(() => {
                const target = collectionTargetId
                  ? collectionTargets?.find((c) => c.id === collectionTargetId)
                  : undefined;
                return onDeclareLabels && target
                  ? { where: target.name, open: () => onDeclareLabels(target.id) }
                  : undefined;
              })()}
            />
          </div>

          {/* Authentication — shared with Quick SSH (password / key file / agent) */}
          <AuthSection
            value={auth}
            onChange={setAuth}
            isEdit={!!connection}
            errors={{ password: errors.password, keyPath: errors.keyPath }}
            // Only on an existing machine, and only where the source offers it: a machine
            // being created has nothing stored, and a viewer's source refuses.
            onReveal={connection && reveal ? () => reveal(connection) : undefined}
            hasStoredPassphrase={connection?.hasStoredPassphrase === true}
            storedKey={
              connection?.authType === 'vaultKey'
                ? {
                    fingerprint: connection.keyFingerprint ?? null,
                    algorithm: connection.keyAlgorithm ?? null,
                  }
                : null
            }
            hasStoredPassword={connection?.hasStoredPassword === true}
          />

          {/* Jump host (ProxyJump): reach this machine through another saved one (a
              bastion). Rite tunnels the SSH session end-to-end; the key never lands
              on the bastion. Chainable when the jump itself has a jump. */}
          <div>
            <label htmlFor="jump-host" className="mb-1 block text-sm font-medium">
              {t('jump.label')}{' '}
              <span className="font-normal text-muted-foreground">({t('jump.optional')})</span>
            </label>
            <select
              id="jump-host"
              value={jump}
              onChange={(e) => setJump(e.target.value)}
              className="w-full rounded border border-border bg-input px-3 py-2 text-foreground focus:border-primary focus:outline-none"
            >
              <option value="">{t('jump.direct')}</option>
              {(() => {
                const candidates = (jumpCandidates ?? []).filter((c) => c.id !== connection?.id);
                const groups = new Map<string, ConnectionInfo[]>();
                for (const c of candidates) {
                  const key = c.collectionName ?? c.folder ?? t('jump.ungrouped');
                  (groups.get(key) ?? groups.set(key, []).get(key)!).push(c);
                }
                return Array.from(groups.entries()).map(([group, items]) => (
                  <optgroup key={group} label={group}>
                    {items.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} — {c.username}@{c.hostname}
                      </option>
                    ))}
                  </optgroup>
                ));
              })()}
            </select>
            <p className="mt-1 text-xs text-muted-foreground">{t('jump.hint')}</p>
          </div>

          {/* Colour */}
          <div>
            <label className="mb-1 block text-sm font-medium">{t('connections.color')}</label>
            <SwatchGrid
              palette={SUGGESTED_SWATCHES}
              value={color}
              onPick={setColor}
              // Optional, so it can be taken off again: stored as null, as a machine
              // created without one is.
              onClear={() => setColor('')}
              testPrefix="machine-colour"
              size="large"
            />
          </div>

          {/* Health-check (ADR 0017): a machine can opt out of active probing. */}
          <div>
            <label className="mb-1 block text-sm font-medium">{t('connections.healthCheck')}</label>
            <select
              value={hcOptOut ? 'off' : 'inherit'}
              onChange={(e) => setHcOptOut(e.target.value === 'off')}
              className="w-full rounded border border-border bg-input px-3 py-2 text-foreground focus:border-primary focus:outline-none"
            >
              <option value="inherit">{t('connections.hcInherit')}</option>
              <option value="off">{t('connections.hcOff')}</option>
            </select>
            <p className="mt-1.5 text-xs text-muted-foreground">{t('connections.hcWhy')}</p>
          </div>

          {/* Save-to-collection target (ADR 0016) — accounts context only */}
          {collectionTargets && collectionTargets.length > 0 && (
            <div>
              <label className="mb-1 block text-sm font-medium">
                {t('connections.saveToCollection')}
              </label>
              <select
                value={collectionTargetId}
                onChange={(e) => setCollectionTargetId(e.target.value)}
                disabled={!!connection}
                className="w-full rounded border border-border bg-input px-3 py-2 text-foreground focus:border-primary focus:outline-none disabled:opacity-60"
              >
                {collectionTargets.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
              {connection && (
                <p className="mt-1 text-xs text-muted-foreground">
                  {t('connections.collectionMoveUnsupported')}
                </p>
              )}
            </div>
          )}

          {/* Optional Fields - Collapsible */}
          <details className="rounded border border-border p-4">
            <summary className="cursor-pointer font-medium">{t('common.advancedOptions')}</summary>
            <div className="mt-4 space-y-4">
              {/* Folder — a personal organiser label (not sharing; that's a collection) */}
              <div>
                <label className="mb-1 block text-sm font-medium">{t('connections.folder')}</label>
                <input
                  type="text"
                  value={folder}
                  onChange={(e) => setFolder(e.target.value)}
                  placeholder={t('connections.folderPlaceholder')}
                  className="w-full rounded border border-border bg-input px-3 py-2 text-foreground focus:border-primary focus:outline-none"
                />
              </div>

              {/* Notes */}
              <div>
                <label className="mb-1 block text-sm font-medium">{t('connections.notes')}</label>
                <textarea
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder={t('connections.notesPlaceholder')}
                  rows={3}
                  className="w-full rounded border border-border bg-input px-3 py-2 text-foreground focus:border-primary focus:outline-none"
                />
              </div>

              {/* Pre-connect hook: a local command run before the SSH session opens
                  (e.g. bring up a VPN, refresh an SSO token). Runs in a PTY so
                  interactive helpers work; a non-zero exit aborts the connection. */}
              <div>
                <label className="mb-1 block text-sm font-medium">{t('preconnect.label')}</label>
                <textarea
                  value={preconnect}
                  onChange={(e) => setPreconnect(e.target.value)}
                  onInput={(e) => {
                    const el = e.currentTarget;
                    el.style.height = 'auto';
                    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
                  }}
                  placeholder={t('preconnect.placeholder')}
                  rows={2}
                  spellCheck={false}
                  className="w-full resize-y rounded border border-border bg-input px-3 py-2 font-mono text-sm text-foreground min-h-[52px] focus:border-primary focus:outline-none"
                />
                <p className="mt-1 text-xs text-muted-foreground">{t('preconnect.hint')}</p>
              </div>

              {/* SSH Keep-Alive Settings */}
              <div ref={keepAliveDropdownRef}>
                <label className="mb-1 block text-sm font-medium">{t('sshKeepAlive.label')}</label>
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setShowKeepAliveDropdown(!showKeepAliveDropdown)}
                    className="w-full rounded border border-border bg-input px-3 py-2 text-left text-foreground focus:border-primary focus:outline-none flex justify-between items-center"
                  >
                    <span>{getKeepAliveLabel()}</span>
                    <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M19 9l-7 7-7-7"
                      />
                    </svg>
                  </button>

                  {/* Dropdown Menu */}
                  {showKeepAliveDropdown && (
                    <div className="absolute z-10 mt-1 w-full rounded border border-border bg-background shadow-lg divide-y divide-border">
                      <button
                        type="button"
                        onClick={() => handleKeepAliveChange('disabled')}
                        className="w-full px-3 py-2 text-left hover:bg-muted transition-colors"
                      >
                        {t('sshKeepAlive.disabled')}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleKeepAliveChange(15)}
                        className="w-full px-3 py-2 text-left hover:bg-muted transition-colors"
                      >
                        15 {t('sshKeepAlive.seconds')}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleKeepAliveChange(30)}
                        className="w-full px-3 py-2 text-left hover:bg-muted transition-colors"
                      >
                        30 {t('sshKeepAlive.seconds')}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleKeepAliveChange(60)}
                        className="w-full px-3 py-2 text-left hover:bg-muted transition-colors"
                      >
                        60 {t('sshKeepAlive.seconds')}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleKeepAliveChange(-1)}
                        className="w-full px-3 py-2 text-left hover:bg-muted transition-colors"
                      >
                        {t('sshKeepAlive.custom')}
                      </button>
                    </div>
                  )}
                </div>
                <p className="text-sm text-muted-foreground mt-2">
                  {t('sshKeepAlive.description')}
                </p>
              </div>

              {/* Custom Keep-Alive Input */}
              {selectedKeepAlive === -1 && (
                <div>
                  <label className="mb-1 block text-sm font-medium">
                    {t('sshKeepAlive.customLabel')}
                  </label>
                  <input
                    type="number"
                    value={customKeepAlive}
                    onChange={(e) => {
                      setCustomKeepAlive(e.target.value);
                      const val = parseInt(e.target.value);
                      if (!isNaN(val) && val > 0) {
                        setSshKeepAliveInterval(val);
                      }
                    }}
                    placeholder={t('common.seconds')}
                    min="1"
                    max="300"
                    className="w-full rounded border border-border bg-input px-3 py-2 text-foreground focus:border-primary focus:outline-none"
                  />
                </div>
              )}
            </div>
          </details>

          {/* Action Buttons */}
          <div className="flex justify-end gap-3 pt-4">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="rounded bg-secondary px-4 py-2 font-medium text-secondary-foreground hover:bg-secondary/80 disabled:opacity-50"
            >
              {t('connections.cancel')}
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="rounded bg-primary px-4 py-2 font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            >
              {isSubmitting ? t('connections.saving') : t('connections.save')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
