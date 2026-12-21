const noComments = {
  meta: {
    type: "suggestion",
    fixable: "whitespace",
    messages: {
      comment:
        "Remove this comment. Make the code say it with a name, a type, a test or a lint rule.",
    },
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (comment.type !== "Shebang")
            context.report({
              messageId: "comment",
              loc: comment.loc,
              fix(fixer) {
                const spansLines = comment.loc.start.line !== comment.loc.end.line;
                return fixer.replaceTextRange(
                  [comment.range[0], comment.range[1]],
                  spansLines ? "\n" : " ",
                );
              },
            });
        }
      },
    };
  },
};

export default { meta: { name: "comments" }, rules: { "no-comments": noComments } };
