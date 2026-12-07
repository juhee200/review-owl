import { normalizeFindingPath } from './diff.ts';
import { bodyHasMarker } from './marker.ts';
import type { Finding } from './review/schema.ts';

/** PR에 이미 게시된 지적이 가리키는 코드 위치. 새 지적이 같은 위치를 가리키면 다시 게시하지 않는다. */
export interface PostedLocation {
  file: string;
  /** 줄 범위(head 커밋 기준). 줄 없이 파일만 가리킨 지적이면 null. */
  lines: { start: number; end: number } | null;
}

/** GitHub PR 리뷰 한 건에서 쓰는 값. */
export interface PostedReview {
  id: number;
  body: string;
}

/** GitHub PR 코드 줄 코멘트 한 건에서 쓰는 값. */
export interface PostedComment {
  /** 이 코멘트가 속한 리뷰. */
  reviewId: number | null;
  /** 답글이면 원래 코멘트의 id. */
  replyTo: number | null;
  path: string;
  /** 여러 줄 코멘트의 첫 줄. 한 줄이면 null. */
  startLine: number | null;
  /** 최신 커밋 기준 마지막 줄. 코멘트가 달린 코드가 바뀌면(outdated) GitHub가 null로 준다. */
  line: number | null;
}

// render.ts가 리뷰 본문에 쓰는 형식. v0.3.x까지는 제목 앞에 심각도 이모지가 없다.
const BODY_HEADING = /^#### (?:\S+ )?\[P[0-3]\] /;
const BODY_LOCATION = /^`(.+?)(?::(\d+)(?:-(\d+))?)?`$/;
const FENCE_OPEN = /^ {0,3}(`{3,})/;

/**
 * 리뷰 본문에 담은 지적의 위치를 읽는다. diff 밖을 가리켜 코드 줄에 달지 못한 지적과, HTTP 422로 본문에 모두 넣어 게시한 지적이다.
 * 줄 번호는 게시한 커밋 기준이다. 인용한 코드 안의 `####` 줄을 제목으로 읽지 않도록 코드 블록은 건너뛴다.
 */
export function parseBodyLocations(body: string): PostedLocation[] {
  // GitHub 웹에서 고친 본문은 줄 끝이 CRLF다.
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  const locations: PostedLocation[] = [];
  let fence: string | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (fence !== null) {
      const trimmed = line.trim();
      if (trimmed.length >= fence.length && /^`+$/.test(trimmed)) fence = null;
      continue;
    }
    const opened = FENCE_OPEN.exec(line);
    if (opened !== null) {
      fence = opened[1] ?? '```';
      continue;
    }
    if (!BODY_HEADING.test(line)) continue;
    const location = BODY_LOCATION.exec(lines[index + 1] ?? '');
    if (location === null) continue;
    const start = location[2] === undefined ? null : Number(location[2]);
    locations.push({
      // 게시할 때 멘션을 막으려고 넣은 폭 없는 공백을 지운다.
      file: (location[1] ?? '').replaceAll('​', ''),
      lines: start === null ? null : { start, end: location[3] === undefined ? start : Number(location[3]) },
    });
  }
  return locations;
}

/**
 * 이 도구가 게시한 리뷰(본문에 표식이 있는 리뷰)의 지적 위치만 모은다.
 * 사람이 쓴 리뷰와 코멘트, 지적에 단 답글은 넣지 않는다.
 * 코드가 바뀌어 outdated가 된 코멘트도 넣지 않는다. 바뀐 코드에 대한 지적은 새 지적으로 본다.
 */
export function collectPostedLocations(reviews: readonly PostedReview[], comments: readonly PostedComment[]): PostedLocation[] {
  const ownReviews = reviews.filter((review) => bodyHasMarker(review.body));
  const ownReviewIds = new Set(ownReviews.map((review) => review.id));
  const locations = ownReviews.flatMap((review) => parseBodyLocations(review.body));
  for (const comment of comments) {
    if (comment.reviewId === null || !ownReviewIds.has(comment.reviewId) || comment.replyTo !== null || comment.line === null) continue;
    locations.push({ file: comment.path, lines: { start: comment.startLine ?? comment.line, end: comment.line } });
  }
  return locations;
}

/**
 * 같은 파일의 겹치는 줄을 가리키면 이미 게시한 지적으로 본다. 줄 없는 지적은 같은 파일의 줄 없는 지적과 비교한다.
 * 제목과 설명은 리뷰마다 표현이 달라 비교하지 않는다. 그래서 같은 줄의 다른 문제도 이미 게시한 지적으로 본다.
 */
export function isAlreadyPosted(finding: Finding, posted: readonly PostedLocation[]): boolean {
  const file = normalizeFindingPath(finding.file);
  const start = finding.line;
  const end = finding.endLine ?? finding.line;
  return posted.some(({ file: postedFile, lines }) => {
    if (postedFile !== file) return false;
    if (start === null || end === null || lines === null) return start === null && lines === null;
    return start <= lines.end && lines.start <= end;
  });
}

/** 지적을 새로 게시할 것(fresh)과 이미 게시해 뺄 것(repeated)으로 나눈다. 순서는 그대로 둔다. */
export function splitByPosted(findings: readonly Finding[], posted: readonly PostedLocation[]): { fresh: Finding[]; repeated: Finding[] } {
  const fresh: Finding[] = [];
  const repeated: Finding[] = [];
  for (const finding of findings) (isAlreadyPosted(finding, posted) ? repeated : fresh).push(finding);
  return { fresh, repeated };
}

function parseJsonLines(jsonLines: string): Array<Record<string, unknown>> {
  return jsonLines
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const parsed: unknown = JSON.parse(line);
      if (parsed === null || typeof parsed !== 'object') throw new Error('gh 응답 형식이 올바르지 않습니다.');
      return parsed as Record<string, unknown>;
    });
}

function positiveIntegerOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

/** `gh api --jq`가 한 줄에 한 건씩 낸 리뷰 목록을 읽는다. */
export function parsePostedReviews(jsonLines: string): PostedReview[] {
  return parseJsonLines(jsonLines).flatMap((item) => {
    const id = positiveIntegerOrNull(item['id']);
    return id === null ? [] : [{ id, body: typeof item['body'] === 'string' ? item['body'] : '' }];
  });
}

/** `gh api --jq`가 한 줄에 한 건씩 낸 코드 줄 코멘트 목록을 읽는다. */
export function parsePostedComments(jsonLines: string): PostedComment[] {
  return parseJsonLines(jsonLines).map((item) => ({
    reviewId: positiveIntegerOrNull(item['reviewId']),
    replyTo: positiveIntegerOrNull(item['replyTo']),
    path: typeof item['path'] === 'string' ? item['path'] : '',
    startLine: positiveIntegerOrNull(item['startLine']),
    line: positiveIntegerOrNull(item['line']),
  }));
}
