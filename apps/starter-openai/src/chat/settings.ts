// Foundry 리소스의 모델 배포 이름. 배포를 바꾸면 이 값만 수정한다.
export const MODEL = 'gpt-6.1-sol'
export const INSTRUCTIONS = '당신은 친절한 한국어 도우미입니다. 간결하고 정확하게 답하세요.'
export const MAX_OUTPUT_TOKENS = 2048
// store:false이므로 서버에 대화가 남지 않는다. 최근 메시지만 매 요청에 함께 보낸다.
export const HISTORY_LIMIT = 20
