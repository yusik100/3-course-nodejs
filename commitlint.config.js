/**
 * Conventional Commits (spec-04, §2; ADR-0004).
 *
 * Один і той самий конфіг використовують локальний хук `.husky/commit-msg` і крок CI на `pull_request`, тому правила
 * не розходяться: локально неможливо закомітити те, що потім упаде в CI.
 *
 * `defaultIgnores: true` — merge-коміти (`Merge pull request #5 …`), `fixup!`/`squash!` і `revert` git генерує сам,
 * тому їх не перевіряємо. У CI діапазон обмежений комітами PR (`base.sha..head.sha`), тож історія лаб 1–3, зроблена
 * до запровадження правила, не блокує нові зміни.
 */
export default {
  extends: ['@commitlint/config-conventional'],
  defaultIgnores: true,
};
