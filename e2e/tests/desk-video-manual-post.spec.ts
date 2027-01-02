import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { apiAs, storagePath } from '../support/api.ts';
import { pool, q } from '../support/db.ts';
import { MEMBER } from '../support/env.ts';

// GWP-111: a platform Desk item of subkind video_manual_post shows the Reels copy download and the post link.
test.use({ storageState: storagePath('member') });

const title = `GWP111 Instagram refused ${randomUUID().slice(0, 6)}`;
const id = randomUUID();

test.afterAll(async () => {
  await q(`UPDATE desk_items SET status='dismissed' WHERE id=$1`, [id]);
  await pool.end();
});

test('the Desk item offers the Reels copy download and the video post, with no token', async ({ page }) => {
  const api = await apiAs(MEMBER.email, MEMBER.password);
  const projects = (await (await api.get('/api/projects')).json()).projects;
  const projectId = projects.find((p: { key: string }) => p.key === 'TOY').id;
  const orgId = (await q<{ org_id: string }>('SELECT org_id FROM projects WHERE id=$1', [projectId]))[0]!
    .org_id;
  await q(
    `INSERT INTO desk_items (id, org_id, project_id, kind, subkind, title, blocking, data, created_at, updated_at)
     VALUES ($1,$2,$3,'alert','video_manual_post',$4,false,$5,now(),now())`,
    [
      id,
      orgId,
      projectId,
      title,
      JSON.stringify({
        downloadPath: '/api/platform/video/posts/p1/shares/instagram/reels-copy.mp4',
        postPath: '/platform/videos/p1',
      }),
    ],
  );
  await page.goto(`/desk/${id}`);
  const item = page.getByTestId(`desk-item-${id}`);
  await expect(item.getByRole('heading', { name: title })).toBeVisible();
  const block = item.getByTestId('video-manual-post');
  await expect(block.getByTestId('video-manual-download')).toHaveText('Download the Reels copy');
  await expect(block.getByTestId('video-manual-download')).toHaveAttribute(
    'href',
    '/api/platform/video/posts/p1/shares/instagram/reels-copy.mp4',
  );
  await expect(block.getByTestId('video-manual-open')).toHaveText('Open the video post');
});
