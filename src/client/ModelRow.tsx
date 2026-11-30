/**
 * 一行模型：折起来是官方「模型」页那种一行字，展开是这一行的覆盖编辑器。
 *
 * 一行只画三样东西：状态点、名字与网关 id、以及确有必要才出现的标签。容量、输入类型、推理这些
 * 事实不再挤在收起的一行里——官方提供商卡收起的模型行也只写 id 与显示名称，其余事实点开就都在
 * 字段里（容量有值、输入类型有勾选、推理有档位），收起的行因此短到能与官方那几行并排看。
 *
 * 这一份只画、不记：草稿与展开状态都长在页面上，按 props 递下来，动作也由页面绑好这一行的 id 再
 * 递下来。它们确实不是这一行自己的东西——收起一行不丢草稿（收起来不等于放弃，标签会一直挂着），
 * 写完一行页面要顺手把它收起来，两行还各改各的——因此行与编辑器都不持有 state，状态只有页面那一份。
 *
 * 行首那条按钮盖满整行，与官方模型行一样整行可点：名字过长时省略，id 跟在名字后面，标签跟在
 * id 后面；状态点与箭头都不许被挤走。行本身（`li` 与官方模型卡的外框）由列表那一层画，key 也在那儿。
 *
 * @module dsh-aperture/client/ModelRow
 */

import {
  Button,
  IconChevronRightOutlineRegular,
  StateDot,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives/client';
import type { StateDotState } from '@deepseek-ai/dsh-client-ui-primitives/client';
import type { ReactNode } from 'react';
import type { PanelModel } from '../report.ts';
import { overrideKeyNames, pendingChanges, type RowDraft } from './draft.ts';
import type { PanelTranslate } from './locales.ts';
import { ModelEditor } from './ModelEditor.tsx';

/** 一行要的状态与动作：草稿与展开状态由页面持有，这里只按它们画。 */
export interface ModelRowProps {
  /** 报告里的这一行。 */
  model: PanelModel;
  /** 这一行此刻的草稿（没改过就是生效值本身）。 */
  draft: RowDraft;
  /** 展开没有。 */
  open: boolean;
  /** 正在跑的动作名；非空即禁用这一行的控件。 */
  busy: string;
  /** 最近一轮注册出去的路由名；`undefined` 是「这一轮没走到注册」，不是「没注册成」。 */
  registeredRoutes: readonly string[] | undefined;
  /** 字典。 */
  t: PanelTranslate;
  /** 展开或收起这一行。 */
  onToggle: () => void;
  /** 改这一行的几个字段。 */
  onStage: (changes: Partial<RowDraft>) => void;
  /** 取消这一行的编辑。 */
  onCancel: () => void;
  /** 写下这一行的改动。 */
  onSave: () => void;
  /** 撤销这一行的覆盖。 */
  onClear: () => void;
}

/**
 * 这一行的状态点：绿是注册上去了、灰是没注册上去、黄是根本没有路由能服务它。
 *
 * 点旁边那句 `title` 就是它的说法——官方 `StateDot` 自己是 `aria-hidden`，说给谁听得由这里给。
 * 那一轮没走到注册（`registeredRoutes` 缺失）时不装作「没注册上去」：报告里根本没有这一项。
 *
 * @param {object} model - 报告里的这一行。
 * @param {readonly string[]|undefined} registeredRoutes - 最近一轮注册出去的路由名。
 * @param {Function} t - 字典。
 * @returns {object} 点的状态与它的说法。
 */
function publishState(
  model: PanelModel,
  registeredRoutes: readonly string[] | undefined,
  t: PanelTranslate,
): { state: StateDotState; title: string } {
  if (model.route === undefined) return { state: 'warning', title: t('statusUnserved') };
  if (registeredRoutes === undefined) return { state: 'idle', title: t('statusUnknown') };
  return registeredRoutes.includes(model.route)
    ? { state: 'done', title: t('statusPublished') }
    : { state: 'idle', title: t('statusNotPublished') };
}

/**
 * 一行模型：收起时是官方模型行那一行字，展开之后是那个编辑器。
 *
 * @param {object} props - 这一行的草稿、展开状态、字典与几个动作。
 * @returns {object} 这一行的内容（`li` 由列表那一层画）。
 */
export function ModelRow(props: ModelRowProps): ReactNode {
  const { model, draft, open, busy, registeredRoutes, t, onToggle, onStage, onCancel, onSave, onClear } = props;
  const overrides = model.overrideKeys ?? [];
  const status = publishState(model, registeredRoutes, t);
  return (
    <>
      <Button
        type="button"
        size="sm"
        className="dap-cardHead"
        aria-expanded={open ? 'true' : 'false'}
        onClick={onToggle}
      >
        <span className="dap-status" role="img" aria-label={status.title} title={status.title}>
          <StateDot state={status.state} size={8} />
        </span>
        <span className="dap-identity">
          <span className="dap-name" title={model.name}>{model.name}</span>
          <span className="dap-modelId" title={model.id}>{model.id}</span>
        </span>
        {overrides.length === 0
          ? null
          : (
            // 这一层只为挂 `title`：官方 `Tag` 除了 tone/className/children 什么都不透传，
            // 想让人 hover 看出「覆盖的是哪几项」就得自己在外面套一层。
            <span className="dap-tagWrap" title={overrideKeyNames(overrides, t)}>
              <Tag tone="neutral">{t('overriddenCount', { count: overrides.length })}</Tag>
            </span>
          )}
        {pendingChanges(model, draft) > 0 ? <Tag tone="warning">{t('dirtyTag')}</Tag> : null}
        <span className="dap-chevron" data-open={open ? 'true' : 'false'}>
          <IconChevronRightOutlineRegular size={14} />
        </span>
      </Button>
      {open
        ? (
          <ModelEditor
            model={model}
            draft={draft}
            busy={busy}
            t={t}
            onStage={onStage}
            onCancel={onCancel}
            onSave={onSave}
            onClear={onClear}
          />
        )
        : null}
    </>
  );
}
