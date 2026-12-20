import { StreamLanguage, indentUnit } from '@codemirror/language'
import { javascript } from '@codemirror/lang-javascript'
import { python } from '@codemirror/lang-python'
import { json } from '@codemirror/lang-json'
import { html } from '@codemirror/lang-html'
import { css } from '@codemirror/lang-css'
import { xml } from '@codemirror/lang-xml'
import { markdown } from '@codemirror/lang-markdown'
import { yaml } from '@codemirror/lang-yaml'
import { sql } from '@codemirror/lang-sql'
import { go } from '@codemirror/lang-go'
import { rust } from '@codemirror/lang-rust'
import { java } from '@codemirror/lang-java'
import { cpp } from '@codemirror/lang-cpp'
import { php } from '@codemirror/lang-php'
import { shell } from '@codemirror/legacy-modes/mode/shell'
import { powerShell } from '@codemirror/legacy-modes/mode/powershell'
import { csharp, kotlin, dart, scala } from '@codemirror/legacy-modes/mode/clike'
import { ruby } from '@codemirror/legacy-modes/mode/ruby'
import { lua } from '@codemirror/legacy-modes/mode/lua'
import { swift } from '@codemirror/legacy-modes/mode/swift'
import { toml } from '@codemirror/legacy-modes/mode/toml'
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile'
import { properties } from '@codemirror/legacy-modes/mode/properties'
import { diff } from '@codemirror/legacy-modes/mode/diff'
import { EditorState, type Extension } from '@codemirror/state'
import { completeFromList, ifNotIn, snippetCompletion, type CompletionSource } from '@codemirror/autocomplete'

const modes: Record<string, () => Extension> = {
    js: javascript, jsx: () => javascript({jsx:true}),
    ts: () => javascript({typescript:true}), tsx: () => javascript({typescript:true,jsx:true}),
    py: python, json, html, xml, css, md: markdown, yaml, sql, go, rs: rust, java, cpp, php,
    sh: () => StreamLanguage.define(shell), ps1: () => StreamLanguage.define(powerShell),
    cs: () => StreamLanguage.define(csharp), kt: () => StreamLanguage.define(kotlin),
    rb: () => StreamLanguage.define(ruby), lua: () => StreamLanguage.define(lua),
    swift: () => StreamLanguage.define(swift), scala: () => StreamLanguage.define(scala),
    dart: () => StreamLanguage.define(dart), toml: () => StreamLanguage.define(toml),
    dockerfile: () => StreamLanguage.define(dockerFile), ini: () => StreamLanguage.define(properties),
    diff: () => StreamLanguage.define(diff),
}
const aliases: Record<string,string> = {
    mjs:'js', cjs:'js', mts:'ts', cts:'ts', pyw:'py', pyi:'py', jsonc:'json', jsonl:'json',
    htm:'html', vue:'html', svg:'xml', scss:'css', less:'css', markdown:'md', mdown:'md', mkd:'md',
    yml:'yaml', c:'cpp', h:'cpp', hpp:'cpp', cc:'cpp', cxx:'cpp', bash:'sh', zsh:'sh',
    bashrc:'sh', zshrc:'sh', psm1:'ps1', kts:'kt', properties:'ini', env:'ini', patch:'diff',
}
const keywords: Record<string,string> = {
    go:'package import func var const type struct interface map chan defer go select range switch case return for if else nil true false',
    rs:'fn pub let mut impl struct enum match use mod crate self trait return if else while for in async await move',
    java:'package import public private protected static final class interface extends implements new void String int boolean return if else for while switch try catch throw this',
    cpp:'include define namespace using template class struct public private static void int double char const auto return if else switch case for while true false nullptr',
    cs:'using namespace public private class interface static async await new void string int bool var return if else foreach true false null',
    sh:'if then elif else fi for in do done while case esac function export local echo printf exit return set',
    ps1:'function param foreach if else return Write-Host Write-Output Get-ChildItem Set-Location',
    php:'namespace use class public private function static return if else foreach echo new',
    rb:'def class module end if else elsif unless do while return require',
    lua:'local function end if then else elseif return for in do while nil true false',
    json:'true false null', yaml:'true false null',
}

// JavaScript and Python already supply language-aware snippets and local variables.
const templates: Record<string, [string,string][]> = {
    js:[['log','console.log(${value})${}'], ['fn','function ${name}(${params}) {\n\t${}\n}']],
    py:[['main','if __name__ == "__main__":\n\t${}'], ['print','print(${value})${}']],
    go:[['func','func ${name}(${params}) {\n\t${}\n}'],['iferr','if err != nil {\n\treturn err\n}']],
    rs:[['fn','fn ${name}(${params}) {\n\t${}\n}']],
    sh:[['if','if ${condition}; then\n\t${}\nfi'],['for','for ${item} in ${items}; do\n\t${}\ndone']],
    java:[['sout','System.out.println(${value});${}']],
    cpp:[['for','for (int ${i} = 0; ${i} < ${n}; ++${i}) {\n\t${}\n}']],
    md:[['link','[${text}](${url})']],
}

export function languageExtensions(filePath:string, text:string):Extension {
    const suffix=filePath.split(/[.\\/]/).pop()!.toLowerCase()
    const id=Object.hasOwn(aliases,suffix)?aliases[suffix]:suffix
    if(!Object.hasOwn(modes,id))return []
    const mode=modes[id]()
    const key=['jsx','ts','tsx'].includes(id)?'js':id
    const indent=text.slice(0,8192).match(/^(\t| {2,8})(?=\S)/m)?.[1] ??
        (id==='go'?'\t':['py','java','cpp','cs','rs','php'].includes(id)?'    ':'  ')
    const snippets=(templates[key]??[]).map(([label,body])=>snippetCompletion(body,{label,type:'snippet',boost:5}))
    const words=(keywords[key]?.split(' ')??[]).map(label=>({label,type:'keyword'}))
    const extras=ifNotIn(['String','LineComment','BlockComment','Comment'],completeFromList([...snippets,...words]))
    return [mode,indentUnit.of(indent), ...(words.length||snippets.length?[extraData(extras)]:[])]
}

export function extraData(autocomplete: CompletionSource):Extension {
    return EditorState.languageData.of(()=>[{autocomplete}])
}
