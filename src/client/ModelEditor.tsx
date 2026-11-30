/**
 * 展开之后那一行的覆盖编辑器：只写这一行。
 *
 * 它不持有 state：草稿与动作都是页面按这一行绑好之后递下来的 props（见 [ModelRow.tsx](./ModelRow.tsx)）。
 * 编辑器自己算的都是**这一帧的读数**——改了哪几项、哪一项读不出来、界面认不得的覆盖有哪些——它们
 * 全在草稿与报告里，重算一遍比记一份不会漂。
 *
 * 版面照官方提供商卡里那张模型编辑器：字段两个一组并排放，标签在上、控件在下，不再分「名称与协议」
 * 「容量」这种小节；协议、输入类型与推理各占一整行。控件使用官方组件，字号、圆角和键盘反馈跟随宿主。
 *
 * 一行一个「保存」，不摆批量：一份草稿对应多行时「按了保存到底写了哪几行」没有答案。动作左边那句
 * 「有 N 项改动还没写下去」与行首那颗标签走的是同一个数（`pendingChanges`），按下去之前先知道这一按
 * 会不会真的写。
 *
 * @module dsh-aperture/client/ModelEditor
 */

import {
  Button,
  Checkbox,
  IconChevronDownOutlineRegular,
  Menu,
  SegmentedControl,
  SettingsValueField,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives/client';
import { useState, type ReactNode } from 'react';
import type { PanelModel } from '../report.ts';
import type { FactSource } from '../types.ts';
import {
  EDITABLE_KEYS,
  capacityBad,
  declaredIn,
  overrideKeyNames,
  pendingChanges,
  type RowDraft,
  type TextFieldKey,
} from './draft.ts';
import { formatCapacity } from './format.ts';
import type { LocaleKey, PanelTranslate } from './locales.ts';

/** 事实来源 → 字典键；未知来源原样显示。 */
const SOURCE_KEYS: Readonly<Record<string, LocaleKey>> = {
  aperture: 'sourceAperture',
  'models.dev': 'sourceModelsDev',
  config: 'sourceConfig',
  default: 'sourceDefault',
};

/**
 * 协议下拉的选项：显示官方「模型」页给这三个协议的产品名，存的值仍是 schema 标识符。
 *
 * 那一页自己就是这么分工的（`protocolOpenAiCompletions` → `openai-completions`），这里跟它一致：
 * 界面上用产品名，写进配置的是标识符，于是选择器里的路由名与这个下拉里的名字是同一套词。
 */
const PROTOCOLS: ReadonlyArray<{ value: string; label: LocaleKey }> = [
  { value: 'follow', label: 'reasoningFollow' },
  { value: 'openai-completions', label: 'protocolOpenAiCompletions' },
  { value: 'openai-responses', label: 'protocolOpenAiResponses' },
  { value: 'anthropic-messages', label: 'protocolAnthropicMessages' },
];

/** 菜单只记是否展开，选中的协议仍来自这一行的草稿。 */
function ProtocolMenu({ id, value, disabled, t, onChange }: {
  id: string;
  value: string;
  disabled: boolean;
  t: PanelTranslate;
  onChange: (value: string) => void;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const selectedId = value || 'follow';
  const label = PROTOCOLS.find((option) => option.value === selectedId)?.label;
  return (
    <Menu
      open={open && !disabled}
      anchor={(
        <Button
          id={id}
          variant="outline"
          size="sm"
          disabled={disabled}
          aria-haspopup="menu"
          aria-expanded={open && !disabled}
          aria-labelledby={`${id}-label ${id}-value`}
          aria-describedby={`${id}-help ${id}-source`}
          onClick={() => setOpen((previous) => !previous)}
        >
          <span id={`${id}-value`}>{label === undefined ? value : t(label)}</span>
          <IconChevronDownOutlineRegular size={14} />
        </Button>
      )}
      className="dap-controlStart"
      items={PROTOCOLS.map((option) => ({ id: option.value, label: t(option.label) }))}
      selectedId={selectedId}
      onSelect={(id) => {
        onChange(id === 'follow' ? '' : id);
        setOpen(false);
      }}
      onClose={() => setOpen(false)}
      autoFocus
      portal
      minWidthFromAnchor
    />
  );
}

/** 一个文本类覆盖字段的读写词汇与说明。 */
interface TextFieldCopy {
  /** 字段名的字典键。 */
  label: LocaleKey;
  /** 长解释的字典键（官方那个「i」按钮）。 */
  hint: LocaleKey;
  /** 这一项的事实来源怎么取。 */
  source: (model: PanelModel) => FactSource;
  /** 「恢复默认」落到草稿里的值。 */
  cleared: string;
  /** 容量那两项：认 `1M` / `384K`，读不出来的挡住保存。 */
  numeric?: boolean;
  /** 这一项不覆盖时回落到的值，摆在占位符里。 */
  placeholder?: (model: PanelModel) => string;
}

/**
 * 编辑器的注入面：这一行的草稿，以及页面替它绑好的动作。
 *
 * `onStage` 只改草稿（函数式更新在页面那一边，同一个 tick 里连着改几项也不会互相覆盖），落笔全在
 * `onSave` 里——这一层不认识设置文档，也不直接碰端点。
 */
export interface ModelEditorProps {
  /** 报告里的这一行。 */
  model: PanelModel;
  /** 这一行此刻的草稿。 */
  draft: RowDraft;
  /** 正在跑的动作名；非空即禁用控件，`edit:<id>` 是对应行的保存正在飞。 */
  busy: string;
  /** 字典。 */
  t: PanelTranslate;
  /** 改这一行的几个字段。 */
  onStage: (changes: Partial<RowDraft>) => void;
  /** 取消：丢掉这一行的草稿、收起面板，什么都不写。 */
  onCancel: () => void;
  /** 写下这一行的改动。 */
  onSave: () => void;
  /** 撤销这一行的覆盖。 */
  onClear: () => void;
}

/**
 * 一行模型的覆盖编辑器。
 *
 * @param {object} props - 这一行的草稿、字典与几个动作。
 * @returns {object} 编辑器元素。
 */
export function ModelEditor(props: ModelEditorProps): ReactNode {
  const { model, draft, busy, t, onStage, onCancel, onSave, onClear } = props;
  const disabled = busy !== '';
  const overrides = model.overrideKeys ?? [];
  // 界面认不得的键（`reasoningEfforts` 之类）只有「清空覆盖」撤得掉，而那是整条删，得先说清楚。
  const unknown = overrides.filter((key) => !EDITABLE_KEYS.includes(key));
  /** 还没写下去的改动有几项；下面两处说的是同一件事。 */
  const pending = pendingChanges(model, draft);

  /** 来源那句：报告里的事实都有出处，界面按语言渲染它。 */
  const sourceOf = (fact: FactSource): string => t('factSource', {
    source: SOURCE_KEYS[fact] === undefined ? fact : t(SOURCE_KEYS[fact]),
  });

  /**
   * 一个文本类覆盖字段。
   *
   * 官方 `SettingsValueField` 的语义正好对得上：「已覆盖」= 用户层里有这个键（报告给的
   * `overrideKeys`），「恢复默认」= 把草稿改回「不覆盖」，非法草稿只标出来、由保存拦住。
   *
   * 长解释进 `help`（官方那个「i」按钮），输入框下面只留一句来源。外层 `.dap-fieldCell` 只负责
   * 让这一格进两列的栅格；字段自身的间距与控件完全交给官方组件。
   */
  const textField = (key: TextFieldKey, copy: TextFieldCopy) => (
    <div className="dap-fieldCell">
      <SettingsValueField
        id={`dap-${model.id}-${key}`}
        label={t(copy.label)}
        help={{ label: t('fieldHelp', { field: t(copy.label) }), content: t(copy.hint) }}
        hint={sourceOf(copy.source(model))}
        {...(copy.placeholder === undefined ? {} : { placeholder: copy.placeholder(model) })}
        {...(copy.numeric === true ? { numeric: true } : {})}
        text={draft[key]}
        overridden={declaredIn(model, key)}
        // 只有容量那两项用 `1M`/`384K` 的词汇，因此也只有它们会「读不出来」；文本字段写什么都算数。
        invalid={copy.numeric === true && capacityBad(draft[key])}
        overriddenLabel={t('overridden')}
        resetLabel={t('resetField')}
        invalidLabel={t('invalidField')}
        disabled={disabled}
        onEdit={(text) => onStage({ [key]: text })}
        onReset={() => onStage({ [key]: copy.cleared })}
      />
    </div>
  );

  /** 协议只列宿主支持的值。 */
  const protocolField = (
    <div className="dap-stackField">
      <div className="dap-stackHead">
        <span className="dap-stackLabel" id={`dap-${model.id}-protocol-label`}>{t('editProtocol')}</span>
        {declaredIn(model, 'protocol') ? <Tag tone="neutral">{t('overridden')}</Tag> : null}
        {declaredIn(model, 'protocol')
          ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => onStage({ protocol: '' })}
              disabled={disabled}
            >
              {t('resetField')}
            </Button>
          )
          : null}
      </div>
      <ProtocolMenu
        id={`dap-${model.id}-protocol`}
        value={draft.protocol}
        disabled={disabled}
        t={t}
        onChange={(protocol) => onStage({ protocol })}
      />
      <span id={`dap-${model.id}-protocol-help`} className="dap-hint">{t('editProtocolHint')}</span>
      <span id={`dap-${model.id}-protocol-source`} className="dap-hint">
        {sourceOf(declaredIn(model, 'protocol') ? 'config' : 'aperture')}
      </span>
    </div>
  );

  return (
    <div className="dap-editor">
      {unknown.length === 0 && pending === 0
        ? null
        : (
          <div className="dap-editorHead">
            {unknown.length === 0
              ? null
              : (
                <span className="dap-warnNote">
                  {t('editUnknownOverrides', { keys: overrideKeyNames(unknown, t) })}
                </span>
              )}
            {pending > 0
              ? <Tag tone="warning" className="dap-editorDirty">{t('dirtyTag')}</Tag>
              : null}
          </div>
        )}
      <div className="dap-fields">
        {textField('name', {
          label: 'editName',
          hint: 'editNameHint',
          source: (item) => item.provenance.name,
          cleared: '',
        })}
        {textField('alias', {
          label: 'editAlias',
          hint: 'editAliasHint',
          source: () => 'config',
          cleared: '',
        })}
        {textField('contextWindow', {
          label: 'editContextWindow',
          hint: 'editCapacityHint',
          source: (item) => item.provenance.limits,
          cleared: '',
          numeric: true,
          // 清空之后回落到的就是发现到的那个数，摆在占位符里最省事。
          placeholder: (item) => formatCapacity(item.contextWindow),
        })}
        {textField('maxTokens', {
          label: 'editMaxTokens',
          hint: 'editCapacityHint',
          source: (item) => item.provenance.limits,
          cleared: '',
          numeric: true,
          placeholder: (item) => formatCapacity(item.maxTokens),
        })}
        <div className="dap-fieldCell dap-spanFull">{protocolField}</div>
        {/* 输入类型与推理各占一整行，与官方「模型」页一样：输入类型在两个容量字段下面独占一行，
            推理在它下面。分段控件挂 `dap-controlStart`：flex 列的默认拉伸会把它撑满整行。 */}
        <div className="dap-fieldCell dap-spanFull">
          <div className="dap-stackField">
            <span className="dap-stackLabel">{t('editInput')}</span>
            <div className="dap-control">
              <Checkbox
                checked={draft.text}
                onChange={(next) => onStage({ text: next })}
                label={t('modalityText')}
                disabled={disabled}
              />
              <Checkbox
                checked={draft.image}
                onChange={(next) => onStage({ image: next })}
                label={t('modalityImage')}
                disabled={disabled}
              />
              {overrides.includes('input') ? <Tag tone="neutral">{t('overridden')}</Tag> : null}
            </div>
            <span className="dap-hint">{sourceOf(model.provenance.input)}</span>
          </div>
        </div>
        <div className="dap-fieldCell dap-spanFull">
          <div className="dap-stackField">
            <span className="dap-stackLabel">{t('editReasoning')}</span>
            {/* 显式给出 `Value`：`options` 里的字面量会被拓宽成 `string`，不给的话 `onChange`
                拿到的就是 `string`，与草稿上的字面量联合对不上。 */}
            <SegmentedControl<RowDraft['reasoning']>
              id={`dap-${model.id}-reasoning`}
              className="dap-controlStart"
              label={t('editReasoning')}
              value={draft.reasoning}
              options={[
                { value: 'auto', label: t('reasoningFollow') },
                { value: 'on', label: t('reasoningOn') },
                { value: 'off', label: t('reasoningOff') },
              ]}
              onChange={(next) => onStage({ reasoning: next })}
              disabled={disabled}
            />
            <span className="dap-hint">{sourceOf(model.provenance.reasoning)}</span>
          </div>
        </div>
      </div>
      {model.endpoints.length === 0
        ? null
        : (
          <div className="dap-endpoints">
            <span className="dap-stackLabel">{t('factEndpoints')}</span>
            <ul className="dap-endpointList">
              {model.endpoints.map((endpoint) => (
                <li className="dap-endpoint" key={endpoint}>{endpoint}</li>
              ))}
            </ul>
          </div>
        )}
      <div className="dap-actions">
        <span className="dap-actionsNote">
          {pending === 0 ? t('noPendingChanges') : t('pendingChanges', { count: pending })}
        </span>
        <Button variant="outline" onClick={onCancel} disabled={disabled}>
          {t('cancelRow')}
        </Button>
        {overrides.length === 0
          ? null
          : (
            <Button variant="ghost" onClick={onClear} disabled={disabled}>
              {t('clearOverrides')}
            </Button>
          )}
        <Button variant="primary" onClick={onSave} disabled={disabled}>
          {busy === `edit:${model.id}` ? t('saving') : t('saveRow')}
        </Button>
      </div>
    </div>
  );
}
