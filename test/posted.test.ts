import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PullRequest } from '../src/github.ts';
import { bodyHasMarker, buildMarker } from '../src/marker.ts';
import {
  collectPostedLocations,
  isAlreadyPosted,
  parseBodyLocations,
  parsePostedComments,
  parsePostedReviews,
  splitByPosted,
  type PostedComment,
  type PostedLocation,
} from '../src/posted.ts';
import type { CodeQuote } from '../src/quote.ts';
import { buildReviewPost, type RenderInput } from '../src/render.ts';
import type { Finding } from '../src/review/schema.ts';

const SHA = '1234567890abcdef1234567890abcdef12345678';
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

function finding(overrides: Partial<Finding>): Finding {
  return { severity: 'P2', file: 'src/a.kt', line: 1, endLine: null, title: 't', detail: 'd', suggestion: '', ...overrides };
}

function input(findings: Finding[], quotes?: Array<CodeQuote | null>): RenderInput {
  return { pr: PR, sha: SHA, engine: 'claude', model: 'm', durationMs: 1000, result: { summary: 's', findings }, quotes, truncated: false, diffLines: 10 };
}

function comment(overrides: Partial<PostedComment>): PostedComment {
  return { reviewId: 1, replyTo: null, path: 'src/a.kt', startLine: null, line: 10, ...overrides };
}

function at(file: string, start: number, end = start): PostedLocation {
  return { file, lines: { start, end } };
}

describe('리뷰 본문에서 지적 위치 읽기', () => {
  it('게시한 본문의 지적 위치를 읽고, 인용한 코드 안의 제목 모양 줄은 읽지 않는다', () => {
    const findings = [
      finding({ severity: 'P1', file: 'src/b.kt', line: 50, endLine: 52, title: '범위' }),
      finding({ file: 'src/c.kt', line: 7, title: '한 줄' }),
      finding({ severity: 'P3', file: 'docs/guide.md', line: null, title: '줄 없음' }),
    ];
    const quote: CodeQuote = { startLine: 50, lines: ['#### 🔴 [P0] 가짜 제목', '`fake.kt:1`', '```', 'old()'], omittedLines: 3 };
    // 줄 범위가 비어 있으면 모든 지적이 본문에 들어간다. HTTP 422로 다시 게시할 때의 본문과 같다.
    const body = buildReviewPost(input(findings, [quote, null, null]), new Map()).body;
    assert.deepEqual(parseBodyLocations(body), [at('src/b.kt', 50, 52), at('src/c.kt', 7), { file: 'docs/guide.md', lines: null }]);
  });

  it('설명 안의 코드 블록에 있는 제목 모양 줄도 읽지 않는다', () => {
    const detail = '아래처럼 쓴다.\n```md\n#### 🟠 [P1] 코드 안\n`inner.kt:3`\n```\n끝.';
    const body = buildReviewPost(input([finding({ line: 4, title: '바깥', detail })]), new Map()).body;
    assert.deepEqual(parseBodyLocations(body), [at('src/a.kt', 4)]);
  });

  it('본문에 접어 둔 "다시 달지 않은 지적" 목록은 게시한 지적으로 읽지 않는다', () => {
    const repeatedFindings = [finding({ severity: 'P1', file: 'src/old.kt', line: 3, title: '이전 리뷰에 있는 지적' })];
    const body = buildReviewPost({ ...input([finding({ file: 'src/new.kt', line: 9 })]), repeatedFindings }, new Map()).body;
    assert.ok(body.includes('이전 리뷰에 있는 지적 (`src/old.kt:3`)'));
    assert.deepEqual(parseBodyLocations(body), [at('src/new.kt', 9)]);
  });

  it('v0.3.x 형식(이모지 없는 제목)과 CRLF 줄 끝, 멘션 방지 문자가 든 경로도 읽는다', () => {
    const old = `${buildMarker(SHA, 'claude')}\r\n### AI 리뷰\r\n\r\n#### [P1] 옛 제목\r\n\`pkg/@​scope/a.ts:3\`\r\n\r\n설명\r\n`;
    assert.deepEqual(parseBodyLocations(old), [at('pkg/@scope/a.ts', 3)]);
    assert.deepEqual(parseBodyLocations('지적 사항이 없습니다.'), []);
  });
});

describe('collectPostedLocations', () => {
  const ownBody = `${buildMarker(SHA, 'claude')}\n### AI 리뷰\n\n#### 🔵 [P3] 본문 지적\n\`b.kt:1\`\n\n설명\n`;

  it('표식이 있는 리뷰의 지적만 모으고, 사람의 리뷰·코멘트와 답글은 뺀다', () => {
    const collected = collectPostedLocations(
      [
        { id: 1, body: ownBody },
        { id: 2, body: '사람이 쓴 리뷰\n\n#### 🔴 [P0] 사람이 쓴 제목\n`c.kt:1`' },
      ],
      [
        comment({ reviewId: 1, path: 'a.kt', startLine: 8, line: 12 }),
        comment({ reviewId: 1, path: 'a.kt', line: 30 }),
        comment({ reviewId: 3, replyTo: 100, path: 'reply.kt' }),
        comment({ reviewId: 1, replyTo: 100, path: 'reply.kt' }),
        comment({ reviewId: 2, path: 'human.kt' }),
        comment({ reviewId: null, path: 'orphan.kt' }),
      ],
    );
    assert.deepEqual(collected, [at('b.kt', 1), at('a.kt', 8, 12), at('a.kt', 30)]);
  });

  it('코드가 바뀌어 outdated가 된 코멘트는 넣지 않는다', () => {
    const collected = collectPostedLocations([{ id: 1, body: buildMarker(SHA, 'claude') }], [comment({ line: null }), comment({ line: 5 })]);
    assert.deepEqual(collected, [at('src/a.kt', 5)]);
  });
});

describe('이미 게시한 위치 판정', () => {
  const posted: PostedLocation[] = [at('src/a.kt', 10, 14), at('src/b.kt', 97), { file: 'README.md', lines: null }];

  it('같은 파일의 줄 범위가 한 줄이라도 겹치면 이미 게시한 지적으로 본다', () => {
    assert.equal(isAlreadyPosted(finding({ file: 'src/a.kt', line: 14 }), posted), true);
    assert.equal(isAlreadyPosted(finding({ file: './src/a.kt', line: 4, endLine: 10 }), posted), true);
    assert.equal(isAlreadyPosted(finding({ file: 'src/a.kt', line: 12, endLine: 30 }), posted), true);
    assert.equal(isAlreadyPosted(finding({ file: 'src/b.kt', line: 90, endLine: 97 }), posted), true);
  });

  it('겹치지 않는 줄과 다른 파일은 새 지적으로 본다', () => {
    assert.equal(isAlreadyPosted(finding({ file: 'src/a.kt', line: 15 }), posted), false);
    assert.equal(isAlreadyPosted(finding({ file: 'src/a.kt', line: 1, endLine: 9 }), posted), false);
    assert.equal(isAlreadyPosted(finding({ file: 'src/c.kt', line: 12 }), posted), false);
    assert.equal(isAlreadyPosted(finding({ file: 'src/a.kt', line: 12 }), []), false);
  });

  it('줄 없는 지적은 같은 파일의 줄 없는 지적과만 같다고 본다', () => {
    assert.equal(isAlreadyPosted(finding({ file: 'README.md', line: null }), posted), true);
    assert.equal(isAlreadyPosted(finding({ file: 'README.md', line: 3 }), posted), false);
    assert.equal(isAlreadyPosted(finding({ file: 'src/a.kt', line: null }), posted), false);
  });

  it('새 지적과 뺄 지적으로 나누고 순서를 지킨다', () => {
    const findings = [
      finding({ file: 'src/a.kt', line: 11, title: '반복 1' }),
      finding({ file: 'src/a.kt', line: 20, title: '새 1' }),
      finding({ file: 'src/b.kt', line: 97, title: '반복 2' }),
      finding({ file: 'src/c.kt', line: 1, title: '새 2' }),
    ];
    const { fresh, repeated } = splitByPosted(findings, posted);
    assert.deepEqual(fresh.map(({ title }) => title), ['새 1', '새 2']);
    assert.deepEqual(repeated.map(({ title }) => title), ['반복 1', '반복 2']);
    assert.deepEqual(splitByPosted(findings, []).fresh, findings);
  });
});

describe('gh 응답 읽기', () => {
  it('한 줄에 한 건씩 온 리뷰와 코멘트를 읽는다', () => {
    const reviews = parsePostedReviews('{"body":"a","id":1}\n{"body":null,"id":2}\n{"body":"id 없음"}\n');
    assert.deepEqual(reviews, [
      { id: 1, body: 'a' },
      { id: 2, body: '' },
    ]);
    const comments = parsePostedComments(
      '{"line":12,"path":"a.kt","replyTo":null,"reviewId":1,"startLine":8}\n\n{"line":null,"path":"b.kt","replyTo":9,"reviewId":2,"startLine":null}',
    );
    assert.deepEqual(comments, [
      { reviewId: 1, replyTo: null, path: 'a.kt', startLine: 8, line: 12 },
      { reviewId: 2, replyTo: 9, path: 'b.kt', startLine: null, line: null },
    ]);
    assert.deepEqual(parsePostedReviews(''), []);
    assert.throws(() => parsePostedComments('not json'));
  });
});

describe('bodyHasMarker', () => {
  it('어느 커밋의 표식이든 찾고, 여러 번 불러도 결과가 같다', () => {
    const body = `${buildMarker(SHA, 'codex')}\n본문`;
    assert.equal(bodyHasMarker(body), true);
    assert.equal(bodyHasMarker(body), true);
    assert.equal(bodyHasMarker('표식 없음 <!-- 다른 주석 -->'), false);
  });
});
