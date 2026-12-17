import { useState } from 'react';
import { Link } from 'react-router';
import { useMe } from '../api/queries/auth.ts';
import { useDigestPreference, useSetDigestPreference } from '../api/queries/blog.ts';
import { useReporting, useSetExpertMode, useSetTimezone } from '../api/queries/reporting.ts';
import { BriefingToggle } from '../components/BriefingToggle.tsx';
import { UserAvatar } from '../components/Face.tsx';
import { AvatarPicker } from '../components/profile/AvatarPicker.tsx';
import { TwoFactorPanel } from '../components/security/TwoFactorPanel.tsx';
import { MorePagesPanel } from '../components/settings/MorePagesPanel.tsx';
import { NotificationSettings } from '../components/settings/NotificationSettings.tsx';
import { Button, ErrorBox, PageHeader, PageSkeleton, Panel, Select, useToast } from '../components/ui.tsx';
import { browserTimeZone, timeZoneOptions } from '../lib/timezone.ts';

/** Settings: your picture, notifications, your time zone and security. The daily report is the CEO's (Settings of the CEO). */
export function Settings() {
  const me = useMe();
  const reporting = useReporting();
  const setZone = useSetTimezone();
  const setExpert = useSetExpertMode();
  const toast = useToast();
  const digest = useDigestPreference();
  const setDigest = useSetDigestPreference();
  const [picking, setPicking] = useState(false);
  // Your own zone (what saving writes); the daily report follows the Owner's zone, shown separately.
  const zone = me.data?.user.timezone ?? null;
  const isOwner = me.data?.activeOrg?.role === 'owner';

  if (me.isPending)
    return (
      <div className="mx-auto max-w-2xl">
        <PageSkeleton label="Loading settings" />
      </div>
    );
  const detected = browserTimeZone();
  const prefs = reporting.data;

  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-5">
      <PageHeader
        title="Settings"
        sub="Your picture, notifications, time zone and security, and every page that is not in the main menu."
      />
      <MorePagesPanel />
      <ErrorBox error={setZone.error} />

      {me.data?.user && (
        <Panel>
          <div className="flex flex-wrap items-center gap-4">
            <UserAvatar user={me.data.user} size={64} />
            <div className="min-w-0 flex-1">
              <h2 className="text-lg font-semibold text-fg">Your picture</h2>
              <p className="text-sm text-muted">
                A cartoon face, a photo or an image of your own. It shows in the sidebar, the account menu and
                on the answers you give at the desk.
              </p>
            </div>
            <Button data-testid="change-picture" onClick={() => setPicking(true)}>
              Change picture
            </Button>
          </div>
          <AvatarPicker
            open={picking}
            onOpenChange={setPicking}
            name={me.data.user.displayName}
            current={me.data.user.avatar ?? null}
          />
        </Panel>
      )}

      <TwoFactorPanel />

      <Panel>
        <h2 className="text-lg font-semibold text-fg">Expert mode for code changes</h2>
        <p className="mt-1 text-sm text-muted">
          Off, Guildwise describes code work in plain terms ("Your change is live on main", "Waiting for you
          to merge the pull request") and takes care of branches for you. Turn it on to see branch names,
          choose how each card lands, and use the manual merge controls. It only changes what you see.
        </p>
        <label className="mt-4 flex items-start gap-3 text-base text-fg">
          <input
            type="checkbox"
            data-testid="git-expert"
            className="mt-0.5 size-5"
            checked={me.data?.user?.gitExpert === true}
            disabled={setExpert.isPending}
            onChange={(e) =>
              setExpert.mutate(e.target.checked, {
                onSuccess: () => toast.success(e.target.checked ? 'Expert mode is on' : 'Expert mode is off'),
              })
            }
          />
          <span>Show me branches and git controls</span>
        </label>
      </Panel>

      <BriefingToggle />
      <div id="notifications" className="scroll-mt-4">
        <p className="mb-2 text-base">
          <Link
            to="/settings/devices"
            className="text-brand hover:underline"
            data-testid="settings-devices-link"
          >
            Phones and watches
          </Link>
        </p>
        <NotificationSettings />
      </div>

      <Panel>
        <h2 className="text-lg font-semibold text-fg">Weekly blog digest</h2>
        <p className="mt-1 text-sm text-muted">
          One email on Monday mornings with the new articles from the Guildwise HQ blog. Nothing is sent in a
          week without new articles.
        </p>
        <label className="mt-4 flex items-start gap-3 text-base text-fg">
          <input
            type="checkbox"
            data-testid="blog-digest"
            className="mt-0.5 size-5"
            checked={digest.data?.optedIn ?? false}
            disabled={digest.isPending || setDigest.isPending}
            onChange={(e) =>
              setDigest.mutate(e.target.checked, {
                onSuccess: () =>
                  toast.success(e.target.checked ? 'You will get the weekly digest' : 'You are unsubscribed'),
              })
            }
          />
          <span>
            Email me the weekly blog digest
            <span className="block text-sm text-muted">
              {digest.data?.isOwner
                ? 'Owners get it unless they turn it off here.'
                : 'Off unless you turn it on. Every mail also has a one-click unsubscribe link.'}
            </span>
          </span>
        </label>
        <ErrorBox error={digest.error ?? setDigest.error} />
      </Panel>

      <Panel>
        <h2 className="text-lg font-semibold text-fg">Your time zone</h2>
        <p className="mt-1 mb-3 text-sm text-muted" data-testid="timezone-help">
          {isOwner
            ? 'Times on your account show in this zone.'
            : 'Your zone sets how times show on your account.'}
          {prefs &&
            (isOwner
              ? ` Your CEO's daily report is written at ${prefs.dailyAt} on your clock (change the time on the Reporting & alerts tab on the CEO's page).`
              : ` The CEO's daily report follows the Owner's zone (${prefs.effectiveTimezone}) and is written at ${prefs.dailyAt}.`)}{' '}
          We took the zone from your browser the first time you signed in. Until a zone is set, times use UTC.
        </p>
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <Select
            label="Time zone"
            data-testid="timezone"
            value={zone ?? ''}
            onChange={(e) =>
              e.target.value &&
              setZone.mutate(e.target.value, { onSuccess: () => toast.success('Time zone saved') })
            }
            disabled={setZone.isPending}
          >
            {!zone && <option value="">Not set (UTC)</option>}
            {timeZoneOptions(zone).map((z) => (
              <option key={z} value={z}>
                {z}
              </option>
            ))}
          </Select>
          {detected && detected !== zone && (
            <Button
              data-testid="use-browser-zone"
              onClick={() => setZone.mutate(detected, { onSuccess: () => toast.success('Time zone saved') })}
            >
              Use this browser's zone ({detected})
            </Button>
          )}
        </div>
      </Panel>
    </div>
  );
}
