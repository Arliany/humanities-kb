/**
 * Seven manual-evaluation samples (taskbook §33) with the shape each text should
 * elicit. Shared by the 2.0 evaluation and the 1.0 comparison run.
 */

export const SAMPLES = [
  {
    id: 's1_definitional_philosophy',
    discipline: 'philosophy',
    label: '概念定义清晰的哲学段落',
    expect: { argument: false, closeReading: false, conceptBoundary: true, textForm: true },
    text: [
      '所谓「证言知识」，指主体在缺乏亲身观察的情况下，仅凭他人告知而获得的知识。它区别于推论知识：后者由主体自己从已知前提推出；也区别于亲知：后者依赖主体自己的知觉。',
      '证言知识成立需要三个条件：第一，告知者确实处于知道的位置；第二，听者没有相反的证据足以推翻该告知；第三，告知的内容对听者而言是可理解的。三者缺一，只能说听者相信了某件事，不能说听者知道这件事。',
      '这个界定有明显的限度。它无法解释在制度性不信任的环境中，听者即使满足三条件仍然被系统性误导的情况；它也没有说明，当告知者本人也只是转述时，证言链要到哪一环才算可靠。',
    ].join('\n'),
  },
  {
    id: 's2_metaphor_dense',
    discipline: 'literature',
    label: '隐喻密集且存在多义性的理论段落',
    expect: { argument: false, closeReading: true, conceptBoundary: true, textForm: true },
    text: [
      '语言不是一扇朝向世界的窗，而更像一层皮肤：我们以为自己在看外面，其实触到的始终是自己。这个比喻并不安稳，因为皮肤既是被动的承受面，也是主动的界线；它既暴露，也遮蔽。',
      '若顺着这层比喻往下读，「表达」就不再是把内部的东西搬运到外部，而是让某种东西在接触处生成。可这也可能只是修辞的夸张：作者没有说明，如果语言是皮肤，那么「外部」还剩什么位置。',
      '在同一篇文章的另一处，作者又把语言称作「一间我们从未离开的房间」。房间与皮肤并不完全相容：房间暗示外部存在而不可达，皮肤暗示外部只以触碰的方式出现。这个不一致没有被作者处理。',
    ].join('\n'),
  },
  {
    id: 's3_hermeneutic_nonlinear',
    discipline: 'philosophy',
    label: '非线性/诠释性哲学文本',
    expect: { argument: false, closeReading: false, conceptBoundary: true, textForm: true },
    text: [
      '理解从来不是从零开始。我们总是已经带着前见进入文本，而前见既可能遮蔽，也可能开启。于是解释学的任务不是清除前见，而是区分哪些前见使事情本身向我们显现，哪些前见只是把我们锁在自己的预期里。',
      '这听起来像是在为一个不受检验的循环辩护。但循环并不等于任意：文本会抵抗。当我们的预期与文本的细节持续冲突时，抵抗本身成为校正的起点。理解的运动因此是在整体与部分之间来回，而不是一次性的把握。',
      '然而，谁来判定某次抵抗是文本的抵抗，而不是我们自己的疲劳或迟钝？这个问题在文中被提起，却以「需要解释者的德性」草草收束。德性如何被检验，作者没有回答。',
    ].join('\n'),
  },
  {
    id: 's4_explicit_argument',
    discipline: 'philosophy',
    label: '有明确前提与推论的论证段落',
    expect: { argument: true, closeReading: false, conceptBoundary: false, textForm: true },
    text: [
      '本文主张：不能把「自愿」等同于「没有受到强迫」。论证如下。',
      '第一，若自愿仅仅意味着没有外在强制，那么一个在别无选择时仍然签字的人就是自愿的；第二，但我们在直觉上并不认为这种签字表达了签字者的意愿，而只表明他被迫在两害中取其轻；第三，因此，「自愿」至少还需要一个条件：行动者对所选项有实质性的可替代性。',
      '有人会反驳说，实质性可替代性无法操作化，因而这个补充条件没有解释力。回应是：难以操作化不等于没有解释力；它只是要求我们在判断时给出具体情境，而不是套用一个形式定义。',
      '这个论证仍有一个未解决的缺口：它没有说明，当可替代性部分存在时，自愿的程度如何比较。',
    ].join('\n'),
  },
  {
    id: 's5_social_structure_agency',
    discipline: 'social_science',
    label: '社会理论中的结构/能动关系段落',
    expect: { argument: false, closeReading: false, conceptBoundary: true, textForm: true },
    text: [
      '把「结构」理解为外在于行动者的约束，是一种方便但昂贵的简化。制度确实先于个体而存在，但制度的延续依赖个体在具体场景中反复执行它。若没有人按规则办事，规则就只是一段文字。',
      '因此，结构与能动不是两个互相挤压的实体，而是一组时间性的关系：过去的行动沉淀为规则，当下的行动又在重新确认或松动这些规则。这个说法能解释制度为何既稳定又变化。',
      '它的代价是：很难再给出一个独立于行动者解释的「结构强度」指标。当我们说某地基层治理结构很强时，究竟是指规则被反复执行，还是指违规成本很高？作者在这一点上语焉不详。',
    ].join('\n'),
  },
  {
    id: 's6_literary_text',
    discipline: 'literature',
    label: '文学文本（多重图式化面貌与再现对象）',
    expect: { argument: false, closeReading: true, conceptBoundary: false, textForm: true },
    text: [
      '雨下了三天。院子里的水缸满了，浮着一层灰。她把父亲的旧伞撑开，又收起来，反复了三次，最后把伞放回门后。',
      '邻居来敲门，说河堤那边已经封路。她点头，没有请他进来。门关上以后，她站在原处，听雨水顺着屋檐落进缸里，一声比一声轻。',
      '傍晚，她把父亲的鞋摆到门口，鞋尖朝外。这个动作她做了很多年，从父亲还在的时候就开始做；那时候鞋尖朝外，是为了他回来时好穿。',
    ].join('\n'),
  },
  {
    id: 's7_concept_shift',
    discipline: 'interdisciplinary',
    label: '同一概念在不同段落中的意义变化',
    expect: { argument: false, closeReading: false, conceptBoundary: true, textForm: true },
    text: [
      '第一段：作者把「经验」理解为感官接收到的材料。经验是尚未被概念化的给予物，理论的任务是在其上建立秩序。在这个用法里，经验是被动的、先于语言的。',
      '第二段：同一作者后来写道，「经验」是经过训练的眼光所看到的东西；没有受过训练的人不是经验更多，而是根本看不见某些对象。在这里，经验变成了主动的、被实践塑造的能力，而不再是被动材料。',
      '作者没有说明这是同一个概念的两个方面，还是两个不同的概念。若按第一种读法，前后是补充关系；若按第二种读法，前期的「经验」被后期悄悄替换了。文本本身不足以判定。',
    ].join('\n'),
  },
]

