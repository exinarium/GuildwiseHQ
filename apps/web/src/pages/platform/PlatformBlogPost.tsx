import { BLOG_COVER_KEYS, BLOG_TAGS, type BlogPost, type SocialCaptions } from '@aom/shared';
import { useEffect, useState } from 'react';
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
import { statusLabel } from './PlatformBlog.tsx';
import { ArticleEditor } from './PlatformBlogArticle.tsx';

const sourcesToText = (p: BlogPost) => p.sources.map((s) => `${s.title} | ${s.url}`).join('\n');
const textToSources = (t: string) =>
  t
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const i = l.lastIndexOf('|');
      return i > 0 ? { title: l.slice(0, i).trim(), url: l.slice(i + 1).trim() } : { title: l, url: l };
    });

/** Empty captions and empty hashtag lists are left out of the saved post. */
export function cleanSocial(c: SocialCaptions): SocialCaptions {
  const hashtags = Object.fromEntries(Object.entries(c.hashtags ?? {}).filter(([, v]) => v?.length));
  return {
    ...(c.facebookText ? { facebookText: c.facebookText } : {}),
    ...(c.linkedinText ? { linkedinText: c.linkedinText } : {}),
    ...(c.xText ? { xText: c.xText } : {}),
    ...(c.blueskyText ? { blueskyText: c.blueskyText } : {}),
    ...(Object.keys(hashtags).length ? { hashtags } : {}),
  };
}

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
  // the server's copy changed (after a save or an action): show it
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset the form when the stored revision changes
  useEffect(() => {
    setTitle(post.title);
    setSummary(post.summary);
    setBody(post.bodyMarkdown);
    setTags(post.tags);
    setCover(post.coverImage.defaultKey);
    setAlt(post.coverImage.alt);
    setSources(sourcesToText(post));
    setMetaTitle(post.seo.metaTitle ?? '');
    setMetaDesc(post.seo.metaDescription ?? '');
    setNoindex(!!post.seo.noindex);
    setSocial(post.social);
  }, [post.updatedAt]);

  const coverState = useCoverState('blog', post.id);
  const choose = useChooseCover('blog', post.id);
  const regenerate = useRegenerateCover('blog', post.id);
  const stock = useStockCover('blog', post.id);
  const picker = hasCoverPicker(coverState.data) ? coverState.data : null;
  const [altError, setAltError] = useState<string | undefined>();
  const dirty =
    title !== post.title ||
    summary !== post.summary ||
    body !== post.bodyMarkdown ||
    JSON.stringify(tags) !== JSON.stringify(post.tags) ||
    (!picker && cover !== post.coverImage.defaultKey) ||
    alt !== post.coverImage.alt ||
    sources !== sourcesToText(post) ||
    metaTitle !== (post.seo.metaTitle ?? '') ||
    metaDesc !== (post.seo.metaDescription ?? '') ||
    noindex !== !!post.seo.noindex ||
    JSON.stringify(cleanSocial(social)) !== JSON.stringify(cleanSocial(post.social));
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

  const save = () =>
    altOk(alt) &&
    edit.mutate(
      {
        title,
        summary,
        bodyMarkdown: body,
        tags,
        // with the picker, the stock key is the server's (a save never undoes a stock switch)
        coverImage: {
          defaultKey: (picker ? picker.stockKey : cover) as (typeof BLOG_COVER_KEYS)[number],
          alt,
        },
        sources: textToSources(sources),
        seo: {
          ...(metaTitle ? { metaTitle } : {}),
          ...(metaDesc ? { metaDescription: metaDesc } : {}),
          ...(noindex ? { noindex: true } : {}),
        },
        social: cleanSocial(social),
      },
      { onSuccess: () => toast.success('Saved') },
    );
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
