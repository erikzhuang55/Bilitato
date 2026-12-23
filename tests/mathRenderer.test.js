import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const page = {};
page.window = page;
for (const file of ["vendor/katex/katex.min.js", "vendor/markdown-it/markdown-it.umd.min.js", "markdownRenderer.js"]) {
    runInNewContext(readFileSync(new URL("../" + file, import.meta.url), "utf8"), page);
}
const { render, renderMathText } = page.MarkdownRenderer;

describe("Markdown lists and TeX", () => {
    it("renders every bullet style and preserves starting numbers across marker changes", () => {
        const html = render("**行列式**\n* 面积\n+ 体积\n- 方向\n3. 计算\n4) 验证");
        expect(html).toMatch(/<\/strong><\/p>\s*<ul>/);
        expect(html.match(/<li>.*?<\/li>/g)).toEqual(["面积", "体积", "方向", "计算", "验证"].map(s => "<li>" + s + "</li>"));
        expect(html).toMatch(/<ol start="3">\s*<li>计算/);
        expect(html).toMatch(/<ol start="4">\s*<li>验证/);
    });
    it("keeps emphasis, multiplication, decimals and code distinct", () => {
        const html = render("* *斜体* 和 **加粗**，`a*b*c`\n* a*b*c\n3.14 是圆周率近似值");
        expect(html).toContain("<li><em>斜体</em> 和 <strong>加粗</strong>，<code>a*b*c</code></li>");
        expect(html).toMatch(/<li>a\*b\*c<br>\s*3\.14 是圆周率近似值<\/li>/);
        expect(html).not.toContain("<ol");
        expect(render("```text\n* $x$\n```")).toContain("<code>* $x$\n</code>");
    });
    it("does not parse operators inside a multiline formula as bullets", () => {
        for (const start of ["$$", "\\["]) {
            const partial = render(start + "\nx\n+ y\n- z");
            expect(partial).not.toContain("<ul>");
            expect(partial).toContain("+ y<br>- z");
        }
        const html = render("* $a*b*c$\n* \\[\nx\n+ y\n- z\n\\]");
        expect(html.match(/<li>/g)).toHaveLength(2);
        expect(html.match(/class="katex"/g)).toHaveLength(2);
        expect(html).not.toContain("<em>");
    });
});

describe("offline math", () => {
    it("supports nested lists, quotes, strikethrough and code fences", () => {
        const html = render("> **结论**\n\n- 外层\n  - ~~旧值~~ $x$\n\n---\n\n~~~tex\n$x$\n~~~");
        expect(html).toContain('<blockquote class="rich-quote">');
        expect(html).toMatch(/<li>外层\s*<ul>\s*<li><s>旧值<\/s>/);
        expect(html).toContain("<hr>");
        expect(html).toContain("<code>$x$\n</code>");
        expect(html.match(/class="katex"/g)).toHaveLength(1);
    });
    it("keeps HTML, links, images and TeX in attributes safe", () => {
        const html = render('<script>alert(1)</script>\n\n![图](https://example.org/p.png) [网页](https://example.org "标题 $a$") [危险](javascript:alert(1)) [本地](file:///etc)');
        expect(html).not.toMatch(/<script|<img|href="(?:javascript:|file:)|class="katex"/);
        expect(html).toContain('href="https://example.org"');
        expect(html).toContain('rel="noopener noreferrer"');
        expect(html).toContain('target="_blank"');
        expect(html).toContain('title="标题 $a$"');
    });
    it.each(["$a*b*c$", "\\(x_i^2\\)", "$$\\frac{a}{b}$$", "\\[\\int_0^1 x\\,dx\\]"])("renders %s", source => {
        const html = render(source);
        expect(html).toContain('class="katex"');
        expect(html).not.toContain("<em>");
    });
    it("keeps matrices and aligned equations intact", () => {
        expect(render("$$\\begin{aligned}\na &= b \\\\\n- c &= d\n\\end{aligned}$$")).toContain("math-block");
        expect(renderMathText("$\\begin{pmatrix}1&2\\\\3&4\\end{pmatrix}$")).toContain("katex");
    });
    it("preserves money, code and partial output", () => {
        for (const source of ["$100 和 $200", "`$x$`", "```js\n$x$\n```", "\\[x^2", "$$a+b", "\\$x$"]) {
            expect(render(source)).not.toContain("katex");
        }
        expect(render("$$\\badcommand{<img>}$$")).toContain("&lt;img&gt;");
        expect(render("$\\href{javascript:alert(1)}{x}$")).not.toContain("<a ");
    });
    it("preserves surrounding formatting and math inside tables", () => {
        expect(render("**$x$**")).toContain("<strong><span");
        expect(render("| x | y |\n|---|---|\n| $|x|$ | $y$ |").match(/<td>/g)).toHaveLength(2);
    });
});
