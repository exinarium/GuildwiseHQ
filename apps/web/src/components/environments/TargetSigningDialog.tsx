import { type DeployTargetSigning, parseMinisignPublicKey, publicKeyLine } from '@aom/shared';
import { useState } from 'react';
import { ApiError } from '../../api/client.ts';
import { useSetTargetSigning } from '../../api/queries/release-signing.ts';
import { Button, Callout, Dialog, ErrorBox, TextArea } from '../ui.tsx';

/**
 * A pasted minisign SECRET key must never be sent anywhere: the check runs here, before any request. A public key line is
 * exactly 56 characters (`RW` + 54); a secret key line is about 212, and its comment says "secret key".
 */
export function looksLikeSecretKey(text: string): boolean {
  return text.split(/\r?\n/).some((raw) => {
    const l = raw.trim();
    if (/^untrusted comment:/i.test(l)) return /secret key/i.test(l);
    return l.startsWith('RW') && l.length > 56;
  });
}

const SECRET_REFUSED =
  'That is a secret key. Paste the .pub file only; the secret key never leaves your Mac.';

/**
 * The runner signing of one deploy target (project Owner only): the public key the target trusts, whether it deploys only a
 * signed runner, and whether the packaging computer is asked to sign at once. Saving asks "Confirm it's you" through `api()`.
 */
export function TargetSigningDialog({
  projectId,
  targetId,
  name,
  current,
  onClose,
}: {
  projectId: string;
  targetId: string;
  name: string;
  current: DeployTargetSigning | null | undefined;
  onClose: () => void;
}) {
  const save = useSetTargetSigning(projectId);
  const [text, setText] = useState(current?.publicKey ?? '');
  const [required, setRequired] = useState(current ? current.required : true);
  const [autoSign, setAutoSign] = useState(current?.autoSign === true);
  const [removing, setRemoving] = useState(false);

  const secret = looksLikeSecretKey(text);
  const line = publicKeyLine(text);
  const parsed = text.trim() && !secret ? parseMinisignPublicKey(line) : null;
  const problem = secret
    ? SECRET_REFUSED
    : text.trim() && !parsed
      ? 'That is not a minisign public key: paste the .pub file (the line starting RW).'
      : undefined;
  const changesKey = !!current && !!parsed && parsed.keyId !== current.keyId;

  const submit = (signing: { publicKey: string; required: boolean; autoSign: boolean } | null) =>
    save.mutate({ targetId, signing }, { onSuccess: onClose });
  const stepUpRefused = save.error instanceof ApiError && save.error.code === 'step_up_required';

  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={`Guildwise app signing for ${name}`}
      description="The public key this place trusts for the Guildwise app it deploys. Never the secret key."
      footer={
        <>
          {current && !removing && (
            <Button variant="ghost" onClick={() => setRemoving(true)} data-testid="signing-remove">
              Remove signing
            </Button>
          )}
          <span className="ml-auto" />
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          {removing ? (
            <Button
              variant="danger"
              loading={save.isPending}
              onClick={() => submit(null)}
              data-testid="signing-remove-confirm"
            >
              Remove signing
            </Button>
          ) : (
            <Button
              variant="primary"
              disabled={!parsed || secret}
              loading={save.isPending}
              onClick={() => parsed && submit({ publicKey: line, required, autoSign })}
              data-testid="signing-save"
            >
              Save
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-3" data-testid="signing-form">
        {removing ? (
          <Callout tone="warning">
            {name} will accept any Guildwise app again, and the Desk items that ask for a signature close. Confirm
            it&apos;s you to remove it.
          </Callout>
        ) : (
          <>
            <TextArea
              label="Public key (minisign)"
              rows={3}
              value={text}
              onChange={(e) => setText(e.target.value)}
              error={problem}
              hint="Paste the .pub file or choose it below."
              spellCheck={false}
              data-testid="signing-key"
            />
            <input
              type="file"
              accept=".pub,text/plain"
              aria-label="Choose the .pub file"
              data-testid="signing-file"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void f.text().then(setText);
              }}
            />
            {current?.artefact && (
              <p className="text-sm text-muted">
                Artefact{' '}
                <span className="font-mono" data-testid="signing-artefact">
                  {current.artefact}
                </span>
              </p>
            )}
            {parsed && (
              <p className="text-sm text-muted" data-testid="signing-key-id">
                Key id <span className="font-mono">{parsed.keyId}</span>
              </p>
            )}
            <label className="flex min-h-11 items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1 size-4"
                checked={required}
                onChange={(e) => setRequired(e.target.checked)}
                data-testid="signing-required"
              />
              <span>
                <strong>Only deploy a signed Guildwise app</strong>
                <span className="block text-muted">
                  A deploy to {name} waits until the release is signed.
                </span>
              </span>
            </label>
            <label className="flex min-h-11 items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1 size-4"
                checked={autoSign}
                onChange={(e) => setAutoSign(e.target.checked)}
                data-testid="signing-auto"
              />
              <span>
                <strong>Ask for the signature as soon as it is packaged</strong>
                <span className="block text-muted">
                  The computer that packages it signs without asking only if its key was added with
                  --auto-sign; otherwise it asks there. Leave it off when the key is on your Mac: you get a
                  Desk item instead.
                </span>
              </span>
            </label>
            {changesKey && (
              <Callout tone="warning" data-testid="signing-key-change">
                Packaging and signing in progress for {name} are cancelled; package again after saving.
              </Callout>
            )}
          </>
        )}
        {stepUpRefused ? (
          <ErrorBox error={new Error("Confirm it's you to save the signing key.")} />
        ) : (
          <ErrorBox error={save.error} />
        )}
      </div>
    </Dialog>
  );
}
