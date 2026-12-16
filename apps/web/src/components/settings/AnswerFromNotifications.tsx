import { useAnswerSetting, useSaveAnswerSetting } from '../../api/queries/push.ts';

/**
 * Settings: "Answer from notifications". Routine decisions are answered from the notification button itself (30 seconds
 * to undo); passkey decisions never are. On by default once a phone is added; stored per person on the server.
 */
export function AnswerFromNotifications() {
  const setting = useAnswerSetting();
  const save = useSaveAnswerSetting();
  const s = setting.data;
  return (
    <section id="answer-from-notifications" data-testid="answer-from-notifications">
      <h3 className="mt-6 text-base font-semibold text-fg">Answer from notifications</h3>
      {setting.isLoading && <p className="mt-1 text-sm text-muted">Loading…</p>}
      {setting.isError && (
        <p role="alert" className="mt-1 text-sm text-danger">
          Could not load this setting. Try again.
        </p>
      )}
      {s && (
        <label className="mt-2 flex items-start gap-3 text-base text-fg">
          <input
            type="checkbox"
            role="switch"
            aria-checked={s.enabled}
            className="mt-0.5 size-5"
            data-testid="answer-from-notifications-switch"
            checked={s.enabled}
            disabled={save.isPending}
            onChange={(e) => save.mutate(e.target.checked)}
          />
          <span>
            Routine decisions
            <span className="block text-sm text-muted">
              Answer questions, approve plans, tool installs from the trusted list, retries. All can be undone
              for 30 seconds.
            </span>
            <span className="block text-sm text-muted">
              Never from a notification: code merges, releases to your live site, new access for an agent,
              secrets, spending, deleting. Saying no never needs a passkey.
            </span>
            {!s.phoneAdded && s.explicit === null && (
              <span className="block text-sm text-muted" data-testid="answer-from-notifications-empty">
                On once you add a phone.
              </span>
            )}
          </span>
        </label>
      )}
      {save.isError && (
        <p role="alert" className="mt-1 text-sm text-danger">
          Could not save. Try again.
        </p>
      )}
    </section>
  );
}
