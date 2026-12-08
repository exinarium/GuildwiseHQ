import type { BlogPost, NetworkImage } from '@aom/shared';
import { Panel } from '../ui.tsx';

const SOURCE_LABEL: Record<NetworkImage['source'], string> = {
  composed: 'Branded picture',
  generated: 'Generated picture',
  stock: 'Standard picture',
  video: "The video's own picture",
};

function Picture({
  img,
  alt,
  width,
  height,
}: {
  img: NetworkImage;
  alt: string;
  width: number;
  height: number;
}) {
  if (!img.url) return null;
  return (
    <img
      src={img.url}
      alt={alt}
      width={width}
      height={height}
      className="h-auto w-full max-w-xs rounded border border-control"
    />
  );
}

/** Which picture goes to which network, shown before the owner approves a post. */
export function NetworkImages({ post }: { post: BlogPost }) {
  const list = post.coverImages;
  if (!list?.length) return null;
  const by = (t: NetworkImage['target']) => list.find((i) => i.target === t);
  const blog = by('blog');
  const youtube = by('youtube');
  const alt = post.coverImage.alt;
  return (
    <Panel title="Pictures per network">
      <div className="flex flex-col gap-4 text-sm" data-testid="network-images">
        {post.composedPending && (
          <p className="text-muted" data-testid="network-images-pending">
            The branded picture is being made. Until then the picture below is used.
          </p>
        )}
        {blog && (
          <section data-testid="network-images-blog">
            <h3 className="font-medium text-fg">
              Blog page and link previews: Facebook, LinkedIn, X, Bluesky
            </h3>
            <p className="mb-1 text-muted">{SOURCE_LABEL[blog.source]}</p>
            <Picture img={blog} alt={alt} width={1200} height={630} />
          </section>
        )}
        {youtube && (
          <section data-testid="network-images-youtube">
            <h3 className="font-medium text-fg">YouTube thumbnail (the article's video)</h3>
            <p className="mb-1 text-muted">
              {youtube.source === 'video' ? "The video's own thumbnail" : SOURCE_LABEL[youtube.source]}
            </p>
            <Picture img={youtube} alt={alt} width={1280} height={720} />
          </section>
        )}
        <section data-testid="network-images-instagram">
          <h3 className="font-medium text-fg">Instagram</h3>
          <p className="mb-1 text-muted">
            Gets the video only.
            {post.squareImageUrl
              ? " When the article's Short goes to Instagram, this square picture is the Reel's cover."
              : ''}
          </p>
          {post.squareImageUrl && (
            <img
              src={post.squareImageUrl}
              alt={alt}
              width={1080}
              height={1080}
              className="h-auto w-full max-w-[12rem] rounded border border-control"
            />
          )}
        </section>
      </div>
    </Panel>
  );
}
