import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PullRequest } from '../src/github.ts';
import { bodyHasMarkerFor, buildMarker } from '../src/marker.ts';
import { buildReviewPost, formatDuration, renderReview, sanitize, type RenderInput } from '../src/render.ts';
import type { CodeQuote } from '../src/quote.ts';
import type { Finding, ReviewResult } from '../src/review/schema.ts';

const SHA = '1234567890abcdef1234567890abcdef12345678';
const OTHER_SHA = 'f'.repeat(40);
const PR: PullRequest = {
  repo: 'owner/repo',
  number: 7,
  title: 't',
  isDraft: false,
  headSha: SHA,
  headRef: 'feature',
  baseRef: 'develop',
  url: '',
  updatedAt: '',
};

function input(result: ReviewResult, quotes?: Array<CodeQuote | null>, truncated = false): RenderInput {
  return { pr: PR, sha: SHA, engine: 'claude', model: 'm', durationMs: 151_000, result, quotes, truncated, diffLines: 5000 };
}

function render(result: ReviewResult, truncated = false): string {
  return renderReview(input(result, undefined, truncated));
}

function finding(overrides: Partial<Finding>): Finding {
  return { severity: 'P2', file: 'a.kt', line: 1, endLine: null, title: 't', detail: 'd', suggestion: '', ...overrides };
}

describe('marker', () => {
  it('같은 커밋의 표식만 찾는다', () => {
    const body = `앞 내용\n${buildMarker(SHA, 'claude')}\n본문`;
    assert.equal(bodyHasMarkerFor(body, SHA), true);
    assert.equal(bodyHasMarkerFor(body, OTHER_SHA), false);
    assert.equal(bodyHasMarkerFor('표식 없음', SHA), false);
  });
});

describe('renderReview', () => {
  it('표식, 커밋, 심각도별 건수를 넣고 심각도 순으로 정렬한다', () => {
    const body = render({
      summary: '요약',
      findings: [
        finding({ severity: 'P2', file: 'b.kt', line: null, title: '둘째', detail: 'd2' }),
        finding({ severity: 'P1', file: 'a.kt', line: 10, title: '첫째', detail: 'd1', suggestion: 's1' }),
      ],
    });
    assert.ok(body.startsWith(buildMarker(SHA, 'claude')));
    assert.ok(body.includes('`1234567`'));
    assert.ok(body.includes('🔴 P0 0건 · 🟠 P1 1건 · 🟡 P2 1건 · 🔵 P3 0건'));
    assert.ok(body.includes('#### 🟠 [P1] 첫째'));
    assert.ok(body.includes('#### 🟡 [P2] 둘째'));
    assert.ok(body.indexOf('[P1] 첫째') < body.indexOf('[P2] 둘째'));
    assert.ok(body.includes('`a.kt:10`'));
    assert.ok(body.includes('제안: s1'));
    assert.ok(body.includes('2분 31초'));
  });

  it('지적이 없으면 없다고 쓰고, diff를 잘랐으면 알린다', () => {
    const body = render({ summary: '문제 없음', findings: [] }, true);
    assert.ok(body.includes('지적 사항이 없습니다.'));
    assert.ok(body.includes('5000줄'));
  });

  it('AI 문장 안의 멘션과 숨은 표식을 무력화한다', () => {
    const forged = buildMarker(OTHER_SHA, 'claude');
    const body = render({
      summary: `@someone 확인 부탁 ${forged}`,
      findings: [finding({ severity: 'P1', file: 'x', title: '@team 공지' })],
    });
    assert.equal(bodyHasMarkerFor(body, OTHER_SHA), false);
    assert.ok(!/@someone/.test(body));
    assert.ok(!/@team/.test(body));
    assert.equal(sanitize('a@b.com'), 'a@​b.com');
    assert.equal(sanitize('`@message || x`를 확인 @someone'), '`@message || x`를 확인 @​someone');
    assert.equal(sanitize('`<!-- x -->`'), '`&lt;!-- x -->`');
  });
});

describe('코드 인용', () => {
  it('지적한 범위를 확장자 언어의 코드 블록으로 인용하고, 생략한 줄 수를 알린다', () => {
    const quote: CodeQuote = { startLine: 10, lines: ['val a = 1', 'val b = 2'], omittedLines: 3 };
    const body = renderReview(input({ summary: 's', findings: [finding({ file: 'src/A.kt', line: 10, endLine: 14 })] }, [quote]));
    assert.ok(body.includes('`src/A.kt:10-14`\n\n```kt\nval a = 1\nval b = 2\n```\n<sub>이하 3줄 생략</sub>'));
  });

  it('코드 안의 백틱이 블록을 닫지 못하게 하고, 숨은 표식을 끊는다', () => {
    const forged = buildMarker(OTHER_SHA, 'claude');
    const quote: CodeQuote = { startLine: 1, lines: ['```', forged], omittedLines: 0 };
    const body = renderReview(input({ summary: 's', findings: [finding({ file: 'README' })] }, [quote]));
    assert.ok(body.includes('\n````\n```\n'));
    assert.equal(bodyHasMarkerFor(body, OTHER_SHA), false);
    assert.equal(bodyHasMarkerFor(body, SHA), true);
  });
});

describe('buildReviewPost', () => {
  const ranges = new Map([['src/a.kt', [{ start: 5, end: 20 }, { start: 40, end: 45 }]]]);
  const quote: CodeQuote = { startLine: 50, lines: ['old()'], omittedLines: 0 };

  it('diff 안의 지적은 코드 줄 코멘트로, 밖의 지적은 인용과 함께 본문으로 보낸다', () => {
    const result: ReviewResult = {
      summary: 's',
      findings: [
        finding({ severity: 'P3', file: './src/a.kt', line: 50, title: '밖', detail: 'd-out' }),
        finding({ severity: 'P1', file: './src/a.kt', line: 10, endLine: 12, title: '안', detail: 'd-in', suggestion: 'fix' }),
        finding({ severity: 'P2', file: 'src/a.kt', line: 18, endLine: 30, title: '걸침' }),
      ],
    };
    const post = buildReviewPost(input(result, [quote, null, null]), ranges);
    assert.deepEqual(
      post.comments.map(({ path, startLine, line }) => ({ path, startLine, line })),
      [
        { path: 'src/a.kt', startLine: 10, line: 12 },
        { path: 'src/a.kt', startLine: 18, line: 20 },
      ],
    );
    assert.equal(post.comments[0]?.body, '**🟠 [P1] 안**\n\nd-in\n\n제안: fix\n\n<sub>AI 리뷰 · Claude Code</sub>');
    assert.ok(post.body.includes('지적 2건은 해당 코드 줄에 코멘트로 남겼습니다.'));
    assert.ok(post.body.includes('아래 1건은'));
    assert.ok(post.body.includes('#### 🔵 [P3] 밖'));
    assert.ok(post.body.includes('```kt\nold()\n```'));
    assert.ok(!post.body.includes('d-in'));
  });

  it('한 줄 지적은 시작 줄 없이 보내고, 줄이 없거나 diff에 없는 파일은 본문에 둔다', () => {
    const result: ReviewResult = {
      summary: 's',
      findings: [
        finding({ file: 'src/a.kt', line: 42 }),
        finding({ file: 'src/a.kt', line: null }),
        finding({ file: 'src/other.kt', line: 42 }),
      ],
    };
    const post = buildReviewPost(input(result), ranges);
    assert.deepEqual(post.comments.map(({ startLine, line }) => ({ startLine, line })), [{ startLine: null, line: 42 }]);
    assert.ok(post.body.includes('아래 2건은'));
  });

  it('로컬 본문은 모든 지적을 담고 코드 줄 코멘트 안내를 넣지 않는다', () => {
    const result: ReviewResult = { summary: 's', findings: [finding({ file: 'src/a.kt', line: 10, title: '안' })] };
    assert.equal(buildReviewPost(input(result), new Map()).body, renderReview(input(result)));
    const body = renderReview(input(result));
    assert.ok(body.includes('#### 🟡 [P2] 안'));
    assert.ok(!body.includes('코드 줄에 코멘트로'));
  });
});

describe('formatDuration', () => {
  it('분과 초로 나타낸다', () => {
    assert.equal(formatDuration(45_000), '45초');
    assert.equal(formatDuration(125_400), '2분 5초');
  });
});

describe('추가 리뷰 기준 표시', () => {
  it('적용했을 때만 리뷰 본문에 한 줄 표시하고 기준 내용은 싣지 않는다', () => {
    const result: ReviewResult = { summary: 's', findings: [] };
    assert.ok(!renderReview(input(result)).includes('추가 리뷰 기준'));
    const body = renderReview({ ...input(result), customInstructions: true });
    assert.ok(body.includes('- 추가 리뷰 기준 적용 (작성자 PC의 설정)'));
    assert.ok(body.indexOf('- 결과:') < body.indexOf('- 추가 리뷰 기준 적용'));
  });
});

describe('이전 리뷰의 지적 표시', () => {
  const repeated = [
    finding({ severity: 'P3', file: 'src/b.kt', line: 7, title: '낮은 심각도' }),
    finding({ severity: 'P1', file: 'src/a.kt', line: 10, endLine: 12, title: '@team 높은 심각도' }),
  ];

  it('다시 달지 않은 지적이 없으면 아무것도 표시하지 않는다', () => {
    const empty: ReviewResult = { summary: 's', findings: [] };
    for (const body of [renderReview(input(empty)), renderReview({ ...input(empty), repeatedFindings: [] })]) {
      assert.ok(!body.includes('이전 리뷰'));
      assert.ok(!body.includes('<details>'));
      assert.ok(body.includes('\n지적 사항이 없습니다.'));
    }
  });

  it('다시 달지 않은 지적의 건수를 밝히고, 제목과 위치를 맺음 문구 앞에 접힌 목록으로 싣는다', () => {
    const body = renderReview({ ...input({ summary: 's', findings: [] }), repeatedFindings: repeated });
    assert.ok(body.includes('- 이전 리뷰에서 같은 코드 위치에 이미 게시한 지적 2건은 다시 달지 않았습니다.'));
    assert.ok(body.includes('새로 지적할 사항이 없습니다.'));
    assert.ok(!body.includes('\n지적 사항이 없습니다.'));
    assert.ok(body.includes('<details>\n<summary>다시 달지 않은 지적 2건</summary>\n\n'));
    // 심각도 순으로 적고, 제목 안의 멘션은 무력화한다.
    assert.ok(body.includes('\n- 🟠 [P1] @\u200bteam 높은 심각도 (`src/a.kt:10-12`)\n- 🔵 [P3] 낮은 심각도 (`src/b.kt:7`)\n\n</details>\n\n---\n'));
    // 심각도별 건수와 코드 인용은 새로 게시하는 지적만 다룬다.
    assert.ok(body.includes('🔴 P0 0건 · 🟠 P1 0건 · 🟡 P2 0건 · 🔵 P3 0건'));
    assert.ok(!body.includes('#### '));
  });

  it('새 지적은 평소대로 싣고, PR에 올리는 본문에도 접힌 목록을 넣는다', () => {
    const result: ReviewResult = { summary: 's', findings: [finding({ file: 'src/a.kt', line: 30, title: '새 지적' })] };
    const post = buildReviewPost({ ...input(result), repeatedFindings: repeated }, new Map([['src/a.kt', [{ start: 25, end: 40 }]]]));
    assert.equal(post.comments.length, 1);
    assert.ok(post.body.includes('지적 1건은 해당 코드 줄에 코멘트로 남겼습니다.'));
    assert.ok(post.body.includes('<summary>다시 달지 않은 지적 2건</summary>'));
    assert.ok(!post.body.includes('지적할 사항이 없습니다'));
  });
});
