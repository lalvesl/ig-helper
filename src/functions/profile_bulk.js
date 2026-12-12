import { getUserId, getStories, getHighlightStories, getUserHighSizeProfile, buildGraphQLData } from "../utils/api";
import { logger, triggerDownload } from "../utils/general";
/*! ESLINT IMPORT END !*/

/**
 * Bulk profile download.
 * Saves, for the profile that is currently open:
 *   ig-helper/<username>/profile.txt|json   bio + profile info
 *   ig-helper/<username>/avatar.jpg
 *   ig-helper/<username>/posts/<date>_<code>/NN.jpg|mp4 + caption.txt
 *   ig-helper/<username>/posts.json         index of every post (captions, dates, likes...)
 *   ig-helper/<username>/stories/<date>_<id>.jpg|mp4   (active stories only)
 *   ig-helper/<username>/highlights/<title>/<date>_<id>.jpg|mp4
 *
 * Everything goes through the same GraphQL endpoint the Instagram web app uses (the REST /api/v1
 * profile endpoints answer 404 to userscripts). It goes slowly on purpose (random pauses between
 * requests) so Instagram does not rate-limit the account.
 */

const BULK_RESERVED_PATHS = new Set([
    'explore', 'reels', 'reel', 'p', 'stories', 'direct', 'accounts', 'tv', 'about',
    'legal', 'developer', 'web', 'api', 'challenge', 'emails', 'nametag', 'oauth'
]);

const BULK_POSTS_CRN = 'comet.igweb.PolarisProfilePostsTabRoute';

const BULK_POSTS_DATA = {
    count: 12,
    include_reel_media_seen_timestamp: true,
    include_relationship_info: true,
    latest_besties_reel_media: true,
    latest_reel_media: true
};

const BULK_POSTS_RELAY = {
    __relay_internal__pv__PolarisProductTagIndicatorEnabledrelayprovider: true,
    __relay_internal__pv__PolarisLinksInMediaEnabledrelayprovider: false,
    __relay_internal__pv__PolarisMultiCaptionCarouselEnabledrelayprovider: true,
    __relay_internal__pv__PolarisShortDramaEnabledrelayprovider: true,
    __relay_internal__pv__PolarisSEOIsCrawlerrelayprovider: false,
    __relay_internal__pv__PolarisThreadsStyleCommentsEnabledrelayprovider: false,
    __relay_internal__pv__PolarisReelsRecoDebugOverlayEnabledrelayprovider: false
};

const bulkState = { running: false, cancelled: false, errors: [], failedDownloads: 0 };

function bulkFail(section, err) {
    const reason = err?.message || err?.error || err?.details || String(err);
    console.error('[IG Helper bulk]', section, err);
    bulkState.errors.push(`${section}: ${reason}`);
}

function bulkSleep(min, max) {
    return new Promise(resolve => setTimeout(resolve, min + Math.random() * (max - min)));
}

function bulkGetProfileUsername() {
    const first = location.pathname.split('/').filter(s => s.length > 0).at(0);
    if (!first || BULK_RESERVED_PATHS.has(first.toLowerCase())) return null;
    return first;
}

function bulkSetStatus(text) {
    let $panel = $('#IG_BULK_STATUS');
    if (!$panel.length) {
        $panel = $(
            '<div id="IG_BULK_STATUS" style="position:fixed;right:16px;bottom:16px;z-index:99999;' +
            'background:#111;color:#fff;padding:12px 14px;border-radius:8px;font-size:13px;' +
            'max-width:380px;white-space:pre-line;box-shadow:0 2px 12px rgba(0,0,0,.5);line-height:1.4">' +
            '<div class="IG_BULK_TEXT"></div>' +
            '<button class="IG_BULK_CANCEL" style="margin-top:8px;cursor:pointer">Cancel</button></div>'
        );
        $panel.find('.IG_BULK_CANCEL').on('click', () => {
            bulkState.cancelled = true;
            $panel.find('.IG_BULK_TEXT').text('Cancelling...');
        });
        $('body').append($panel);
    }
    $panel.find('.IG_BULK_TEXT').text(text);
}

function bulkCloseStatus(text, delay = 8000) {
    bulkSetStatus(text);
    $('#IG_BULK_STATUS .IG_BULK_CANCEL').remove();
    setTimeout(() => $('#IG_BULK_STATUS').remove(), delay);
}

/**
 * Run one of the web app's GraphQL queries and resolve with the parsed JSON.
 */
function bulkGraphQL(docId, variables, friendlyName, crn) {
    return new Promise((resolve, reject) => {
        const api = buildGraphQLData(docId, variables, friendlyName, crn || null, null);

        GM_xmlhttpRequest({
            method: 'POST',
            url: api.url,
            data: api.body,
            headers: api.headers,
            onload: (res) => {
                const text = res.responseText || '';
                if (res.status === 429) return reject(new Error('RATE_LIMIT'));

                let obj;
                try {
                    obj = JSON.parse(text);
                }
                catch (err) {
                    return reject(new Error(`${friendlyName}: HTTP ${res.status}, not JSON: ${text.slice(0, 100).replace(/\s+/g, ' ')}`));
                }

                if (res.status < 200 || res.status >= 300) {
                    return reject(new Error(`${friendlyName}: HTTP ${res.status}`));
                }
                if (obj?.errors?.length && !obj.data) {
                    return reject(new Error(`${friendlyName}: ${JSON.stringify(obj.errors).slice(0, 150)}`));
                }
                resolve(obj);
            },
            onerror: () => reject(new Error(`${friendlyName}: network error`))
        });
    });
}

function bulkDownloadFile(url, name) {
    return new Promise(resolve => {
        GM_download({
            url,
            name,
            onload: () => resolve(true),
            onerror: (err) => {
                bulkState.failedDownloads++;
                if (bulkState.failedDownloads <= 3) bulkFail(`download ${name}`, err);
                resolve(false);
            },
            ontimeout: () => resolve(false)
        });
    });
}

function bulkDownloadText(text, name) {
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    return new Promise(resolve => {
        GM_download({
            url,
            name,
            onload: () => {
                URL.revokeObjectURL(url);
                resolve(true);
            },
            onerror: (err) => {
                // e.g. extension not in the Tampermonkey download whitelist: fall back to a plain download
                logger('bulk text download failed, using fallback', name, err);
                try {
                    triggerDownload(blob, name.split('/').at(-1));
                }
                catch (e) {
                    logger('bulk text fallback failed', e);
                }
                resolve(true);
            }
        });
    });
}

function bulkBestImage(node) {
    const candidates = [...(node?.image_versions2?.candidates || [])];
    candidates.sort((a, b) => (b.width || 0) - (a.width || 0));
    return candidates[0]?.url || null;
}

/**
 * Flatten a post/story item into a list of downloadable files.
 */
function bulkCollectMedia(item) {
    const nodes = item.carousel_media?.length ? item.carousel_media : [item];
    const files = [];
    for (const node of nodes) {
        const videoUrl = node.video_versions?.[0]?.url;
        if (videoUrl) {
            files.push({ url: videoUrl, ext: 'mp4' });
        }
        else {
            const imageUrl = bulkBestImage(node);
            if (imageUrl) files.push({ url: imageUrl, ext: 'jpg' });
        }
    }
    return files;
}

function bulkSafeName(text, fallback) {
    const clean = String(text || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').trim().slice(0, 60);
    return clean || fallback;
}

function bulkDate(timestamp) {
    return new Date(Number(timestamp) * 1000).toISOString().slice(0, 10);
}

/**
 * onProfileBulkDownload
 * @description Download bio, avatar, every post (media + caption), active stories and highlights of the open profile.
 *
 * @return {Promise<void>}
 */
export async function onProfileBulkDownload() {
    if (bulkState.running) {
        alert('A profile download is already running.');
        return;
    }

    const username = bulkGetProfileUsername();
    if (!username) {
        alert('Open an Instagram profile page first (instagram.com/<username>).');
        return;
    }

    if (!confirm(`Download everything from @${username}?\n\nBio, avatar, all posts (with captions), active stories and highlights.\nThis can take a long time and creates many files.`)) {
        return;
    }

    bulkState.running = true;
    bulkState.cancelled = false;
    bulkState.errors = [];
    bulkState.failedDownloads = 0;
    const base = `ig-helper/${username}`;
    const summary = { posts: 0, files: 0, stories: 0, highlights: 0, highlightItems: 0 };

    try {
        bulkSetStatus(`@${username}: resolving profile...`);
        const userInfo = await getUserId(username);
        const userId = String(userInfo.user.pk ?? userInfo.user.id);

        /* ---------- bio / profile info ---------- */
        let profile = null;
        try {
            const resp = await bulkGraphQL(
                '29442174885450179',
                {
                    enable_integrity_filters: true,
                    id: userId,
                    __relay_internal__pv__PolarisCannesGuardianExperienceEnabledrelayprovider: true,
                    __relay_internal__pv__PolarisCASB976ProfileEnabledrelayprovider: false,
                    __relay_internal__pv__PolarisProfileInformTreatmentBannerEnabledrelayprovider: false,
                    __relay_internal__pv__PolarisWebSchoolsEnabledrelayprovider: false,
                    __relay_internal__pv__PolarisProfileRingsGradientEnabledrelayprovider: true,
                    __relay_internal__pv__PolarisLegalReportEnabledrelayprovider: false,
                    __relay_internal__pv__PolarisRepostsConsumptionEnabledrelayprovider: false,
                    __relay_internal__pv__PolarisShortDramaEnabledrelayprovider: true
                },
                'PolarisProfilePageContentQuery'
            );
            profile = resp?.data?.user || null;
            if (!profile) throw new Error('PolarisProfilePageContentQuery: no data.user in response');
        }
        catch (err) {
            if (err?.message === 'RATE_LIMIT') throw err;
            bulkFail('bio', err);
        }

        if (profile) {
            const links = (profile.bio_links || []).map(l => l.url || l.lynx_url).filter(Boolean);
            const lines = [
                `Username: ${profile.username || username}`,
                `Name: ${profile.full_name || ''}`,
                `Verified: ${!!profile.is_verified}`,
                `Private: ${!!profile.is_private}`,
                `Category: ${profile.category || ''}`,
                `Link: ${profile.external_url || ''}`,
                `Bio links: ${links.join(' , ')}`,
                `Followers: ${profile.follower_count ?? ''}`,
                `Following: ${profile.following_count ?? ''}`,
                `Posts: ${profile.media_count ?? ''}`,
                '',
                'Bio:',
                profile.biography || ''
            ];
            await bulkDownloadText(lines.join('\n'), `${base}/profile.txt`);
            await bulkDownloadText(JSON.stringify({
                id: userId,
                username: profile.username || username,
                full_name: profile.full_name,
                biography: profile.biography,
                external_url: profile.external_url,
                bio_links: links,
                category: profile.category,
                is_verified: profile.is_verified,
                is_private: profile.is_private,
                followers: profile.follower_count,
                following: profile.following_count,
                posts: profile.media_count,
                fetched_at: new Date().toISOString()
            }, null, 2), `${base}/profile.json`);
        }

        /* ---------- avatar ---------- */
        bulkSetStatus(`@${username}: avatar...`);
        try {
            let avatar = profile?.hd_profile_pic_url_info?.url || null;
            if (!avatar) {
                try {
                    avatar = await getUserHighSizeProfile(userId);
                }
                // eslint-disable-next-line no-unused-vars
                catch (err) {
                    avatar = profile?.profile_pic_url || userInfo.user.profile_pic_url;
                }
            }
            if (avatar) await bulkDownloadFile(avatar, `${base}/avatar.jpg`);
        }
        catch (err) {
            bulkFail('avatar', err);
        }

        /* ---------- posts ---------- */
        const postIndex = [];
        const seenCodes = new Set();
        try {
            let after = null;
            do {
                if (bulkState.cancelled) break;

                const resp = after === null
                    ? await bulkGraphQL(
                        '30256722173933552',
                        { data: BULK_POSTS_DATA, username, ...BULK_POSTS_RELAY },
                        'PolarisProfilePostsQuery'
                    )
                    : await bulkGraphQL(
                        '29992045333816371',
                        {
                            after,
                            before: null,
                            data: BULK_POSTS_DATA,
                            first: 12,
                            include_multi_captions: true,
                            last: null,
                            pass_links_in_media_enabled: false,
                            pass_product_tag_indicator_enabled: true,
                            username,
                            ...BULK_POSTS_RELAY
                        },
                        'PolarisProfilePostsTabContentQuery_connection',
                        BULK_POSTS_CRN
                    );

                const connection = resp?.data?.xdt_api__v1__feed__user_timeline_graphql_connection;
                if (!connection) throw new Error('posts: unexpected response (no timeline connection)');

                for (const edge of connection.edges || []) {
                    if (bulkState.cancelled) break;

                    const item = edge.node;
                    const code = item.code || item.pk;
                    if (seenCodes.has(code)) continue;
                    seenCodes.add(code);

                    const folder = `${base}/posts/${bulkDate(item.taken_at)}_${code}`;
                    const caption = item.caption?.text || '';
                    const files = bulkCollectMedia(item);
                    const saved = [];

                    bulkSetStatus(`@${username}: post ${summary.posts + 1} (${code})\nfiles saved: ${summary.files}`);

                    for (let i = 0; i < files.length; i++) {
                        const name = `${String(i + 1).padStart(2, '0')}.${files[i].ext}`;
                        if (await bulkDownloadFile(files[i].url, `${folder}/${name}`)) {
                            saved.push(name);
                            summary.files++;
                        }
                        await bulkSleep(300, 800);
                    }

                    if (caption) {
                        await bulkDownloadText(caption, `${folder}/caption.txt`);
                    }

                    postIndex.push({
                        code,
                        pk: item.pk,
                        url: `https://www.instagram.com/p/${code}/`,
                        taken_at: item.taken_at,
                        date: bulkDate(item.taken_at),
                        caption,
                        like_count: item.like_count,
                        comment_count: item.comment_count,
                        files: saved
                    });
                    summary.posts++;
                }

                after = connection.page_info?.has_next_page ? connection.page_info.end_cursor : null;
                await bulkSleep(1500, 3000);
            } while (after);
        }
        catch (err) {
            if (err?.message === 'RATE_LIMIT') throw err;
            bulkFail('posts', err);
        }

        if (profile?.is_private && summary.posts === 0) {
            bulkState.errors.push('profile is private and you do not seem to follow it: no posts available');
        }

        if (postIndex.length) {
            await bulkDownloadText(JSON.stringify(postIndex, null, 2), `${base}/posts.json`);
        }

        /* ---------- stories ---------- */
        if (!bulkState.cancelled) {
            bulkSetStatus(`@${username}: stories...`);
            try {
                const stories = await getStories(userId, username);
                const items = stories?.data?.xdt_api__v1__feed__reels_media?.reels_media?.[0]?.items || [];
                for (const item of items) {
                    if (bulkState.cancelled) break;
                    for (const file of bulkCollectMedia(item)) {
                        const name = `${base}/stories/${bulkDate(item.taken_at_timestamp || item.taken_at)}_${item.pk || item.id}.${file.ext}`;
                        if (await bulkDownloadFile(file.url, name)) {
                            summary.files++;
                            summary.stories++;
                        }
                        await bulkSleep(300, 800);
                    }
                }
            }
            catch (err) {
                if (err?.message === 'RATE_LIMIT') throw err;
                bulkFail('stories', err);
            }
        }

        /* ---------- highlights ---------- */
        if (!bulkState.cancelled) {
            bulkSetStatus(`@${username}: highlights...`);
            try {
                const tray = [];
                let trayAfter = null;
                do {
                    const vars = { first: '12', user_id: userId };
                    if (trayAfter) vars.after = trayAfter;
                    const resp = await bulkGraphQL('29801247896135976', vars, 'PolarisProfileStoryHighlightsTrayContentQuery');
                    const highlights = resp?.data?.highlights;
                    if (!highlights) throw new Error('highlights: unexpected response (no data.highlights)');
                    for (const edge of highlights.edges || []) tray.push(edge.node);
                    trayAfter = highlights.page_info?.has_next_page ? highlights.page_info.end_cursor : null;
                } while (trayAfter && !bulkState.cancelled);

                const usedNames = new Set();

                for (let h = 0; h < tray.length; h++) {
                    if (bulkState.cancelled) break;

                    const highlightId = String(tray[h].id).replace(/^highlight:/, '');
                    let folderName = bulkSafeName(tray[h].title, `highlight_${highlightId}`);
                    if (usedNames.has(folderName)) folderName += `_${highlightId}`;
                    usedNames.add(folderName);

                    bulkSetStatus(`@${username}: highlight ${h + 1}/${tray.length} (${folderName})\nfiles saved: ${summary.files}`);

                    try {
                        const response = await getHighlightStories(highlightId);
                        const items = response?.data?.xdt_api__v1__feed__reels_media__connection?.edges?.[0]?.node?.items || [];

                        for (const item of items) {
                            if (bulkState.cancelled) break;
                            for (const file of bulkCollectMedia(item)) {
                                const name = `${base}/highlights/${folderName}/${bulkDate(item.taken_at_timestamp || item.taken_at)}_${item.pk || item.id}.${file.ext}`;
                                if (await bulkDownloadFile(file.url, name)) {
                                    summary.files++;
                                    summary.highlightItems++;
                                }
                                await bulkSleep(300, 800);
                            }
                        }
                        summary.highlights++;
                    }
                    catch (err) {
                        if (err?.message === 'RATE_LIMIT') throw err;
                        bulkFail(`highlight ${highlightId}`, err);
                    }

                    await bulkSleep(1500, 3000);
                }
            }
            catch (err) {
                if (err?.message === 'RATE_LIMIT') throw err;
                bulkFail('highlights', err);
            }
        }

        const problems = bulkState.errors.length
            ? `\n\nProblems (${bulkState.failedDownloads} failed downloads):\n- ` + bulkState.errors.slice(0, 6).join('\n- ') + '\nSee the browser console (F12) for details.'
            : '';
        bulkCloseStatus(
            `${bulkState.cancelled ? 'Cancelled' : 'Done'}: @${username}\n` +
            `${summary.posts} posts, ${summary.stories} stories, ${summary.highlights} highlights (${summary.highlightItems} items), ${summary.files} files.` +
            problems,
            bulkState.errors.length ? 60000 : 8000
        );
    }
    catch (err) {
        logger('onProfileBulkDownload', err);
        const message = err?.message === 'RATE_LIMIT'
            ? 'Instagram is rate limiting requests. Stopped; try again later.'
            : `Failed: ${err?.message || err}`;
        bulkCloseStatus(`${message}\n${summary.posts} posts, ${summary.files} files saved so far.`, 15000);
    }
    finally {
        bulkState.running = false;
    }
}
