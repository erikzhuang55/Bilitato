(function initMarkdownRenderer(global) {
    const md = global.markdownit({ html: false, breaks: true, linkify: false });
    const { escapeHtml } = md.utils;
    const rules = md.renderer.rules;
    md.validateLink = url => /^https?:\/\//i.test(url);
    rules.link_open = (tokens, index, options, env, self) => {
        const title = tokens[index].attrGet("title");
        if (title) tokens[index].attrSet("title", restoreSource(title, env));
        tokens[index].attrSet("target", "_blank");
        tokens[index].attrSet("rel", "noopener noreferrer");
        return self.renderToken(tokens, index, options);
    };
    rules.image = (tokens, index, options, env) => escapeHtml(restoreSource(tokens[index].content, env));
    rules.paragraph_open = (tokens, index) => tokens[index].hidden ? "" : '<p class="rich-text-paragraph">';
    rules.table_open = () => '<div class="rich-table-wrap"><table class="rich-table">';
    rules.table_close = () => "</table></div>\n";
    rules.blockquote_open = () => '<blockquote class="rich-quote">';
    rules.fence = rules.code_block = (tokens, index, options, env) =>
        '<pre class="rich-code"><code>' + escapeHtml(restoreSource(tokens[index].content, env)) + "</code></pre>\n";
    rules.code_inline = (tokens, index, options, env) =>
        "<code>" + escapeHtml(restoreSource(tokens[index].content, env)) + "</code>";

    md.inline.ruler.before("emphasis", "multiplication", (state, silent) => {
        const i = state.pos;
        if (state.src[i] !== "*" || !/\w/.test(state.src.charAt(i - 1)) || !/\w/.test(state.src.charAt(i + 1))) return false;
        if (!silent) state.pending += "*";
        state.pos++;
        return true;
    });

    const mathCache = new Map();
    function renderFormula(raw, tex, block) {
        if (!tex.trim() || tex.length > 4096 || !global.katex) return escapeHtml(raw);
        if (mathCache.has(raw)) return mathCache.get(raw);
        try {
            const math = global.katex.renderToString(tex.trim(), {
                displayMode: block, trust: false, throwOnError: true, maxSize: 20, maxExpand: 500
            });
            const html = '<span class="math-formula' + (block ? ' math-block' : '') + '">' + math + '</span>';
            if (html.length < 32768) {
                if (mathCache.size >= 64) mathCache.delete(mathCache.keys().next().value);
                mathCache.set(raw, html);
            }
            return html;
        } catch {
            return escapeHtml(raw);
        }
    }

    function restoreSource(text, env) {
        return env.pattern ? text.replace(env.pattern, (key, i) => env.formulas[i]?.raw ?? key) : text;
    }

    function renderText(text, env) {
        const escaped = escapeHtml(text);
        if (!env.pattern) return escaped;
        return escaped.replace(env.pattern, (key, i) => {
            const entry = env.formulas[i];
            if (!entry) return key;
            if (entry.tex === undefined) return escapeHtml(entry.raw).replace(/\r?\n/g, "<br>");
            return renderFormula(entry.raw, entry.tex, entry.block);
        });
    }

    rules.text = (tokens, index, options, env) => renderText(tokens[index].content, env);

    function render(value, plain = false) {
        let text = String(value ?? "");
        const env = {};
        if (/[$\\]/.test(text)) {
            const formulas = [];
            let marker = "\uE000";
            while (text.includes(marker)) marker += "\uE001";
            const tokens = /^ {0,3}(~{3,}|`{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[~`]*[ \t]*\r?$|(?![\s\S]))|(`+)[^\n]*?\2|\\\$|\$\$([\s\S]*?)\$\$|\\\[([\s\S]*?)\\\]|\\\((.*?)\\\)|(?<!\$)\$(?![\s$])([^\n$]*?[^\s$])\$(?![\d$])|(?:\$\$|\\\[)[\s\S]*$(?![\s\S])/gm;
            text = text.replace(tokens, (raw, fence, code, display, bracket, paren, inline) => {
                if (fence || code || raw === "\\$") return raw;
                const tex = display ?? bracket ?? paren ?? inline;
                const block = display !== undefined || bracket !== undefined;
                return marker + (formulas.push({ raw, tex, block }) - 1) + marker;
            });
            env.formulas = formulas;
            env.pattern = new RegExp(marker + "(\\d+)" + marker, "g");
        }
        return plain ? renderText(text, env) : md.render(text, env).trim();
    }

    global.MarkdownRenderer = {
        render: text => render(text),
        renderMathText: text => render(text, true)
    };
})(window);

