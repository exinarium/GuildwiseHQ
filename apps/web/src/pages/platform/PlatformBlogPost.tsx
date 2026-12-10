import { BLOG_COVER_KEYS, BLOG_TAGS, type BlogPost, type SocialCaptions } from '@aom/shared';
import { useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router';
import { errorMessage } from '../../api/client.ts';
import {
  useEditPost,
  usePlatformPost,
  usePublishPost,
  useRejectPost,
  useRetryComposition,
  useSharePost,
  useUnpublishPost,
} from '../../api/queries/blog.ts';
import { useChooseCover, useCoverState, useRegenerateCover, useStockCover } from '../../api/queries/cover.ts';
import { BlogBody } from '../../components/blog/BlogBody.tsx';
import { CoverCandidates, hasCoverPicker } from '../../components/blog/CoverCandidates.tsx';
import { NetworkImages } from '../../components/blog/NetworkImages.tsx';
import { SocialCaptionsEditor } from '../../components/blog/SocialCaptionsEditor.tsx';
import {
  Badge,
  Button,
  Callout,
  Dialog,
  ErrorBox,
  PageHeader,
  PageSkeleton,
  Panel,
  Select,
  TextArea,
  TextInput,
  useToast,
} from '../../components/ui.tsx';
import { formatDateTime } from '../../lib/time.ts';
import {
  cleanSocial,
  formFromPost,
  isFormDirty,
  mergeForm,
  type PostForm,
  sourcesToText,
  textToSources,
} from './blogPostForm.ts';
import { statusLabel } from './PlatformBlog.tsx';
import { ArticleEditor } from './PlatformBlogArticle.tsx';

export { cleanSocial } from './blogPostForm.ts';

/** `/platform/blog/:id`: preview exactly as it will render, edit, publish or reject with a reason, unpublish, share status. */
export function PlatformBlogPost() {
  const { id } = useParams();
  const q = usePlatformPost(id);
  if (q.isPending) return <PageSkeleton label="Loading the post" />;
  if (q.isError || !q.data) return <ErrorBox error={q.error} onRetry={() => q.refetch()} />;
  // an article a person wrote has its own authoring view
  if (q.data.originKind === 'manual') return <ArticleEditor post={q.data} />;
  return <Editor post={q.data} />;
}

const ALT_MIN = 5;
const ALT_INPUT_ID = 'blog-cover-alt';
export const ALT_MESSAGE =
  'Describe the cover in at least 5 characters (it is read aloud to people who cannot see it).';

function Editor({ post }: { post: BlogPost }) {
  const edit = useEditPost(post.id);
  const publish = usePublishPost(post.id);
  const reject = useRejectPost(post.id);
  const unpublish = useUnpublishPost(post.id);
  const share = useSharePost(post.id);
  const retryCompose = useRetryComposition(post.id);
  const toast = useToast();
  const [title, setTitle] = useState(post.title);
  const [summary, setSummary] = useState(post.summary);
  const [body, setBody] = useState(post.bodyMarkdown);
  const [tags, setTags] = useState(post.tags);
  const [cover, setCover] = useState<string>(post.coverImage.defaultKey);
  const [alt, setAlt] = useState(post.coverImage.alt);
  const [sources, setSources] = useState(sourcesToText(post));
  const [metaTitle, setMetaTitle] = useState(post.seo.metaTitle ?? '');
  const [metaDesc, setMetaDesc] = useState(post.seo.metaDescription ?? '');
  const [noindex, setNoindex] = useState(!!post.seo.noindex);
  const [social, setSocial] = useState<SocialCaptions>(post.social);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const formNow: PostForm = {
    title,
    summary,
    body,
    tags,
    cover,
    alt,
    sources,
    metaTitle,
    metaDesc,
    noindex,
    social,
  };
  const formRef = useRef(formNow);
  formRef.current = formNow;
  const applyForm = (f: PostForm) => {
    setTitle(f.title);
    setSummary(f.summary);
    setBody(f.body);
    setTags(f.tags);
    setCover(f.cover);
    setAlt(f.alt);
    setSources(f.sources);
    setMetaTitle(f.metaTitle);
    setMetaDesc(f.metaDesc);
    setNoindex(f.noindex);
    setSocial(f.social);
  };
  // the server copy the form was last synced with
  const syncedRef = useRef({ version: post.updatedAt, form: formFromPost(post) });
  // while a save is in flight: what was sent, and the revision the server answered with
  const savingRef = useRef<{ sent: PostForm; savedVersion?: string } | null>(null);
  const [changedElsewhere, setChangedElsewhere] = useState(false);
  // The server's copy changed (a save, an action, a composed cover, a refetch on focus or reconnect).
  // Fields the writer has not touched follow it; fields with unsaved edits keep them, and a notice says so.
  // biome-ignore lint/correctness/useExhaustiveDependencies: merge when the stored revision changes
  useEffect(() => {
    const prev = syncedRef.current;
    if (prev.version === post.updatedAt) return;
    const next = formFromPost(post);
    const cur = formRef.current;
    syncedRef.current = { version: post.updatedAt, form: next };
    const saving = savingRef.current;
    if (saving) {
      // the echo of the writer's own save: saved fields take the stored value, text typed since stays
      applyForm(mergeForm(cur, saving.sent, next).form);
      setChangedElsewhere(false);
      if (saving.savedVersion === post.updatedAt) savingRef.current = null;
      return;
    }
    if (!isFormDirty(cur, prev.form)) {
      applyForm(next);
      setChangedElsewhere(false);
      return;
    }
    applyForm(mergeForm(cur, prev.form, next).form);
    setChangedElsewhere(true);
  }, [post.updatedAt]);
  const loadLatest = () => {
    const latest = formFromPost(post);
    applyForm(latest);
    syncedRef.current = { version: post.updatedAt, form: latest };
    setChangedElsewhere(false);
  };

  const coverState = useCoverState('blog', post.id);
  const choose = useChooseCover('blog', post.id);
  const regenerate = useRegenerateCover('blog', post.id);
  const stock = useStockCover('blog', post.id);
  const picker = hasCoverPicker(coverState.data) ? coverState.data : null;
  const [altError, setAltError] = useState<string | undefined>();
  // with the picker the stock key is the server's, so it never makes the form dirty
  const dirty = isFormDirty(formNow, formFromPost(post), picker ? ['cover'] : []);
  /** Alt text is required: false (and the message, focus on the field) when it is too short. */
  const altOk = (value: string) => {
    if (value.trim().length >= ALT_MIN) {
      setAltError(undefined);
      return true;
    }
    setAltError(ALT_MESSAGE);
    document.getElementById(ALT_INPUT_ID)?.focus();
    return false;
  };
  const coverError = choose.error ?? regenerate.error ?? stock.error;

  const save = () => {
    if (!altOk(alt)) return;
    const sent = formRef.current;
    savingRef.current = { sent };
    edit.mutate(
      {
        title: sent.title,
        summary: sent.summary,
        bodyMarkdown: sent.body,
        tags: sent.tags,
        // with the picker, the stock key is the server's (a save never undoes a stock switch)
        coverImage: {
          defaultKey: (picker ? picker.stockKey : sent.cover) as (typeof BLOG_COVER_KEYS)[number],
          alt: sent.alt,
        },
        sources: textToSources(sent.sources),
        seo: {
          ...(sent.metaTitle ? { metaTitle: sent.metaTitle } : {}),
          ...(sent.metaDesc ? { metaDescription: sent.metaDesc } : {}),
          ...(sent.noindex ? { noindex: true } : {}),
        },
        social: cleanSocial(sent.social),
      },
      {
        onSuccess: (saved) => {
          toast.success('Saved');
          setChangedElsewhere(false);
          // the refetch already brought this revision (and merged it), or the effect clears it when it comes
          if (syncedRef.current.version === saved.updatedAt) savingRef.current = null;
          else if (savingRef.current) savingRef.current.savedVersion = saved.updatedAt;
        },
        onError: () => {
          savingRef.current = null;
        },
      },
    );
  };
  const canPublish = ['in_review', 'draft', 'unpublished'].includes(post.status);
  const anyError = edit.error ?? publish.error ?? reject.error ?? unpublish.error ?? share.error;

  return (
    <div data-testid="blog-post-editor">
      <PageHeader
        title={post.title}
        back={{ to: '/platform/blog', label: 'All posts' }}
        sub={
          <span className="flex flex-wrap items-center gap-2">
            <Badge
              tone={
                post.status === 'published' ? 'success' : post.status === 'rejected' ? 'danger' : 'warning'
              }
            >
              {statusLabel(post.status)}
            </Badge>
            <span className="text-sm">
              {post.origin ?? 'Platform'} · {post.wordCount} words · {formatDateTime(post.updatedAt)}
            </span>
          </span>
        }
        actions={
          <>
            {canPublish && (
              <Button
                variant="primary"
                loading={publish.isPending}
                onClick={() =>
                  altOk(post.coverImage.alt) &&
                  publish.mutate(undefined, { onSuccess: () => toast.success('Published') })
                }
                data-testid="blog-publish"
              >
                {post.status === 'unpublished' ? 'Publish again' : 'Approve and publish'}
              </Button>
            )}
            {['in_review', 'draft', 'unpublished'].includes(post.status) && (
              <Button variant="danger" onClick={() => setRejecting(true)} data-testid="blog-reject">
                Reject
              </Button>
            )}
            {post.status === 'published' && (
              <>
                <a
                  href={`/blog/${post.slug}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex h-9 items-center rounded-control border border-control px-3.5 text-sm font-medium text-fg hover:bg-sunken"
                >
                  View public page
                </a>
                <Button
                  variant="danger"
                  loading={unpublish.isPending}
                  onClick={() =>
                    unpublish.mutate(undefined, { onSuccess: () => toast.success('Unpublished') })
                  }
                  data-testid="blog-unpublish"
                >
                  Unpublish
                </Button>
              </>
            )}
          </>
        }
      />
      <ErrorBox error={anyError} />
      {post.rejectionReason && (
        <Callout tone="danger" title="Rejected" className="mb-4">
          {post.rejectionReason}
        </Callout>
      )}
      {post.warnings.length > 0 && (
        <Callout
          tone="warning"
          title="Content warnings (this post will not auto-publish)"
          className="mb-4"
          data-testid="blog-warnings"
        >
          <ul className="list-disc pl-5">
            {post.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </Callout>
      )}
      {post.autoPublishAt && (
        <Callout tone="info" className="mb-4">
          Publishes by itself on {formatDateTime(post.autoPublishAt)} unless you reject it first.
        </Callout>
      )}
      {post.coverImages?.length ? (
        <div className="mb-5">
          <NetworkImages
            post={post}
            onRetry={() => retryCompose.mutate()}
            retrying={retryCompose.isPending}
            retryError={retryCompose.error}
          />
        </div>
      ) : null}

      <div className="grid gap-5 lg:grid-cols-2">
        <Panel title="Edit">
          <div className="flex flex-col gap-3">
            {changedElsewhere && dirty && (
              <Callout
                tone="info"
                role="status"
                title="This post changed while you were editing"
                data-testid="blog-updated-elsewhere"
                actions={
                  <>
                    <Button size="sm" onClick={loadLatest} data-testid="blog-load-latest">
                      Load the latest
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setChangedElsewhere(false)}>
                      Keep editing
                    </Button>
                  </>
                }
              >
                Your unsaved changes are kept. Load the latest to drop them and show the saved version. Saving
                keeps your version of the fields you changed.
              </Callout>
            )}
            <TextInput
              label="Title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              data-testid="blog-title"
            />
            <TextArea label="Summary" rows={3} value={summary} onChange={(e) => setSummary(e.target.value)} />
            <TextArea
              label="Body (Markdown)"
              rows={18}
              className="font-mono text-sm"
              value={body}
              onChange={(e) => setBody(e.target.value)}
              data-testid="blog-body-input"
              hint="Headings, lists, quotes, code, tables, bold, italic and links. No HTML."
            />
            <fieldset>
              <legend className="mb-1 text-sm font-medium text-fg">Tags</legend>
              <div className="flex flex-wrap gap-3">
                {BLOG_TAGS.map((t) => (
                  <label key={t.key} className="flex items-center gap-1.5 text-sm text-fg">
                    <input
                      type="checkbox"
                      checked={tags.includes(t.key)}
                      onChange={(e) =>
                        setTags((cur) =>
                          e.target.checked ? [...cur, t.key] : cur.filter((x) => x !== t.key),
                        )
                      }
                    />
                    {t.label}
                  </label>
                ))}
              </div>
            </fieldset>
            {picker ? (
              <fieldset className="flex flex-col gap-2" data-testid="blog-cover-picker">
                <legend className="mb-1 text-sm font-medium text-fg">Cover</legend>
                <CoverCandidates
                  noun="cover"
                  state={picker}
                  stock={{
                    label: 'Stock cover',
                    options: BLOG_COVER_KEYS.map((k) => ({ value: k, label: k })),
                  }}
                  onChoose={(k) => choose.mutateAsync(k)}
                  onRegenerate={(b) => regenerate.mutateAsync(b)}
                  onStock={(k) => stock.mutateAsync(k)}
                  busy={
                    choose.isPending
                      ? 'choose'
                      : regenerate.isPending
                        ? 'regenerate'
                        : stock.isPending
                          ? 'stock'
                          : null
                  }
                  lockedReason={dirty ? 'Save your changes first to change the cover.' : undefined}
                  error={coverError ? errorMessage(coverError) : null}
                  alt={{ value: alt, onChange: setAlt, error: altError, inputId: ALT_INPUT_ID }}
                />
              </fieldset>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2">
                <Select label="Cover" value={cover} onChange={(e) => setCover(e.target.value)}>
                  {BLOG_COVER_KEYS.map((k) => (
                    <option key={k} value={k}>
                      {k}
                    </option>
                  ))}
                </Select>
                <TextInput
                  id={ALT_INPUT_ID}
                  label="Cover description"
                  value={alt}
                  error={altError}
                  onChange={(e) => setAlt(e.target.value)}
                />
              </div>
            )}
            <TextArea
              label="Sources (one per line: title | url)"
              rows={4}
              value={sources}
              onChange={(e) => setSources(e.target.value)}
            />
            <div className="grid gap-3 sm:grid-cols-2">
              <TextInput
                label="Search title (max 60)"
                value={metaTitle}
                onChange={(e) => setMetaTitle(e.target.value)}
              />
              <TextInput
                label="Search description (max 160)"
                value={metaDesc}
                onChange={(e) => setMetaDesc(e.target.value)}
              />
            </div>
            <SocialCaptionsEditor value={social} onChange={setSocial} fallback={summary} />
            <label className="flex items-center gap-2 text-sm text-fg">
              <input type="checkbox" checked={noindex} onChange={(e) => setNoindex(e.target.checked)} />
              Ask search engines not to index this post
            </label>
            <div>
              <Button variant="primary" loading={edit.isPending} onClick={save} data-testid="blog-save">
                Save changes
              </Button>
            </div>
          </div>
        </Panel>
        <Panel title="Preview">
          <article data-testid="blog-preview">
            <h2 className="text-2xl font-semibold text-fg">{title}</h2>
            <p className="mt-1 mb-4 text-sm text-subtle">The Guildwise HQ team</p>
            <BlogBody source={body} />
            <p className="mt-6 rounded-control bg-sunken p-3 text-sm text-muted">
              This article was written by an AI agent for Guildwise HQ and is reviewed against its sources.
            </p>
          </article>
        </Panel>
      </div>

      {post.status === 'published' && (
        <Panel title="Social shares" className="mt-5">
          {post.shares.length === 0 ? (
            <p className="text-sm text-muted">
              Nothing shared yet. Connect a network under Blog to share automatically.
            </p>
          ) : (
            <table className="w-full text-sm" data-testid="blog-shares">
              <tbody className="divide-y divide-line">
                {post.shares.map((s) => (
                  <tr key={s.network}>
                    <td className="py-1.5 font-medium capitalize">{s.network}</td>
                    <td className="py-1.5">
                      <Badge
                        tone={s.status === 'sent' ? 'success' : s.status === 'failed' ? 'danger' : 'neutral'}
                      >
                        {s.status}
                      </Badge>
                    </td>
                    <td className="py-1.5 text-muted">
                      {s.url ? (
                        <a
                          href={s.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-brand hover:underline"
                        >
                          Open the post
                        </a>
                      ) : (
                        (s.error ?? '')
                      )}
                      {s.nextAttemptAt && <> · next try {formatDateTime(s.nextAttemptAt)}</>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div className="mt-3">
            <Button
              loading={share.isPending}
              onClick={() =>
                share.mutate(undefined, { onSuccess: () => toast.success('Queued for sharing') })
              }
            >
              Share again (failed networks only)
            </Button>
          </div>
        </Panel>
      )}

      <Dialog
        open={rejecting}
        onOpenChange={setRejecting}
        title="Reject this post?"
        description="The reason is kept with the post. An outside tool that sent it can read the reason, revise and resubmit."
        footer={
          <>
            <Button variant="ghost" onClick={() => setRejecting(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={!reason.trim()}
              loading={reject.isPending}
              onClick={() =>
                reject.mutate(reason.trim(), {
                  onSuccess: () => {
                    setRejecting(false);
                    setReason('');
                    toast.success('Rejected');
                  },
                })
              }
              data-testid="blog-reject-confirm"
            >
              Reject
            </Button>
          </>
        }
      >
        <TextArea
          label="Reason"
          rows={4}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          data-testid="blog-reject-reason"
        />
      </Dialog>
    </div>
  );
}
